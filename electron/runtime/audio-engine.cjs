"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const { needsAlwaysTranscode, needsContainerProbe } = require("../audio-formats.cjs");

const MAX_PROBE_CACHE = 1024;
const MAX_WAV_DATA_BYTES = 0x7fff0000;
const DEFAULT_MAX_CACHE_BYTES = 384 * 1024 * 1024;
const MAX_SINGLE_CACHE_FILE_BYTES = 200 * 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 256 * 1024;

const DIRECT_WAV_CODECS = new Set(["pcm_s16le", "pcm_s24le", "pcm_f32le", "pcm_u8"]);
const DIRECT_OGG_CODECS = new Set(["vorbis", "opus", "flac"]);
const DIRECT_MP4_CODECS = new Set(["aac", "opus", "flac"]);
const HIRES_CODEC_RE = /^(?:flac|alac|ape|wavpack|tta|tak|dsd_|pcm_s24|pcm_s32|pcm_f32|pcm_f64|wmalossless|shorten|mlp|truehd)/i;

function parseProbeOutput(text) {
  const output = String(text || "");
  const durMatch = output.match(/Duration:\s*(\d{1,3}):(\d{2}):(\d{2}(?:\.\d+)?)/i);
  const durationSeconds = durMatch
    ? Math.max(0, Number(durMatch[1] || 0) * 3600 + Number(durMatch[2] || 0) * 60 + Number(durMatch[3] || 0))
    : 0;

  const streamMatch = output.match(/Stream\s+#\d+:\d+[^:]*:\s*Audio:\s*([^,\s(]+)[^,]*,\s*(\d+)\s*Hz,\s*([^,\r\n]+)(?:,\s*([^,\r\n]+))?/i);
  const codec = streamMatch ? String(streamMatch[1] || "").trim().toLowerCase() : "";
  const sampleRate = streamMatch ? Math.max(8000, Number(streamMatch[2]) || 44100) : 44100;
  const channelDesc = streamMatch ? String(streamMatch[3] || "").trim().toLowerCase() : "stereo";
  const sampleFmt = streamMatch ? String(streamMatch[4] || "").trim().toLowerCase() : "";

  let channels = 2;
  if (channelDesc === "mono" || /^1\b/.test(channelDesc)) channels = 1;
  else if (channelDesc === "stereo" || /^2\b/.test(channelDesc)) channels = 2;
  else if (/quad|4\.0|^4\b/.test(channelDesc)) channels = 4;
  else if (/5\.1|^6\b/.test(channelDesc)) channels = 6;
  else if (/7\.1|^8\b/.test(channelDesc)) channels = 8;

  return { durationSeconds, codec, sampleRate, channels, sampleFmt };
}

function choosePcmSpec({ durationSeconds, codec, sampleRate, channels, sampleFmt, ext }) {
  const outChannels = Math.min(2, Math.max(1, Number(channels) || 2));
  let outRate = Number(sampleRate) || 44100;
  if (outRate > 96000) {
    outRate = outRate % 44100 === 0 || outRate % 11025 === 0 ? 88200 : 96000;
  } else if (outRate < 8000) {
    outRate = 44100;
  }

  const isHiRes = HIRES_CODEC_RE.test(codec) ||
    /(?:24|32|flt|dbl)/.test(sampleFmt) ||
    [".flac", ".fla", ".ape", ".wv", ".tta", ".tak", ".alac", ".dsf", ".dff", ".aiff", ".aif", ".aifc", ".shn", ".w64", ".rf64", ".bwf"].includes(ext);

  let bitsPerSample = isHiRes ? 24 : 16;
  const safeDuration = Math.max(0.05, Number(durationSeconds) || 0);
  let totalFrames = Math.max(1, Math.round(safeDuration * outRate));

  if (totalFrames * outChannels * (bitsPerSample / 8) > MAX_WAV_DATA_BYTES && bitsPerSample > 16) {
    bitsPerSample = 16;
  }
  if (totalFrames * outChannels * (bitsPerSample / 8) > MAX_WAV_DATA_BYTES && outRate > 44100) {
    outRate = 44100;
    totalFrames = Math.max(1, Math.round(safeDuration * outRate));
  }

  const blockAlign = outChannels * (bitsPerSample / 8);
  const dataBytes = Math.min(MAX_WAV_DATA_BYTES, totalFrames * blockAlign);
  const totalBytes = 44 + dataBytes;
  const pcmFormat = bitsPerSample === 24 ? "s24le" : "s16le";

  return {
    sampleRate: outRate,
    channels: outChannels,
    bitsPerSample,
    blockAlign,
    pcmFormat,
    dataBytes,
    totalBytes
  };
}

function buildWavHeader({ sampleRate, channels, bitsPerSample, dataBytes }) {
  const header = Buffer.allocUnsafe(44);
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE((36 + dataBytes) >>> 0, 4);
  header.write("WAVE", 8, 4, "ascii");
  header.write("fmt ", 12, 4, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, 4, "ascii");
  header.writeUInt32LE(dataBytes >>> 0, 40);
  return header;
}

function createAudioDecodeEngine({
  getFfmpegPath,
  cacheDir = "",
  fileExists,
  getFileInfoCached,
  maxCacheBytes = DEFAULT_MAX_CACHE_BYTES,
  now = Date.now
}) {
  const probeCache = new Map();
  const pendingProbes = new Map();
  const activeProcesses = new Set();
  let cachePruneRunning = false;
  let stopped = false;

  function touchProbe(key, value) {
    probeCache.delete(key);
    probeCache.set(key, value);
    while (probeCache.size > MAX_PROBE_CACHE) {
      const oldest = probeCache.keys().next().value;
      if (oldest === undefined) break;
      probeCache.delete(oldest);
    }
  }

  function runFfmpegProbe(ffmpegPath, filePath) {
    return new Promise((resolve) => {
      execFile(
        ffmpegPath,
        ["-hide_banner", "-nostdin", "-i", filePath],
        { windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
        (_error, stdout, stderr) => {
          resolve(parseProbeOutput(`${stdout || ""}\n${stderr || ""}`));
        }
      );
    });
  }

  function codecNeedsTranscode(ext, probe) {
    if (needsAlwaysTranscode(ext ? `x${ext}` : "")) return true;
    const codec = probe?.codec || "";
    if (!codec) return true;
    if (ext === ".m4a" || ext === ".m4b" || ext === ".m4r") return !DIRECT_MP4_CODECS.has(codec);
    if (ext === ".wav") return !DIRECT_WAV_CODECS.has(codec) || (probe?.channels || 2) > 2;
    if (ext === ".ogg" || ext === ".oga" || ext === ".webm") return !DIRECT_OGG_CODECS.has(codec);
    return false;
  }

  async function inspectTrack(filePath, options = {}) {
    const cleanPath = String(filePath || "");
    const forceTranscode = Boolean(options.forceTranscode);
    const ext = path.extname(cleanPath).toLowerCase();
    const info = getFileInfoCached(cleanPath);
    if (!cleanPath || !info.exists || !info.isFile || !fileExists(cleanPath)) {
      return { ok: false, exists: false, needsTranscode: false, error: "audio file not found" };
    }

    const always = needsAlwaysTranscode(cleanPath);
    const shouldProbe = forceTranscode || always || needsContainerProbe(cleanPath);
    if (!shouldProbe) {
      return { ok: true, exists: true, needsTranscode: false, codec: ext.slice(1) };
    }

    const ffmpegPath = typeof getFfmpegPath === "function" ? getFfmpegPath() : null;
    if (!ffmpegPath || !fileExists(ffmpegPath)) {
      return {
        ok: !always && !forceTranscode,
        exists: true,
        needsTranscode: false,
        fallbackDirect: true,
        codec: ext.slice(1),
        error: "FFmpeg decoder unavailable"
      };
    }

    const cacheKey = `${cleanPath}|${Math.floor(info.mtimeMs)}|${info.size}|${forceTranscode ? "1" : "0"}`;
    const cached = probeCache.get(cacheKey);
    if (cached) {
      touchProbe(cacheKey, cached);
      return cached;
    }

    let pending = pendingProbes.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const probe = await runFfmpegProbe(ffmpegPath, cleanPath);
        const needsTranscode = forceTranscode || codecNeedsTranscode(ext, probe);
        if (!needsTranscode) {
          const directResult = {
            ok: true,
            exists: true,
            needsTranscode: false,
            codec: probe.codec || ext.slice(1),
            durationSeconds: probe.durationSeconds
          };
          touchProbe(cacheKey, directResult);
          return directResult;
        }
        if (!probe.codec || probe.durationSeconds <= 0) {
          return {
            ok: false,
            exists: true,
            needsTranscode: false,
            fallbackDirect: !always && !forceTranscode,
            codec: probe.codec || "",
            error: "Could not probe audio stream"
          };
        }
        const spec = choosePcmSpec({ ...probe, ext });
        const header = buildWavHeader(spec);
        const cacheHash = crypto
          .createHash("sha1")
          .update(`${cleanPath}|${Math.floor(info.mtimeMs)}|${info.size}|${spec.sampleRate}|${spec.channels}|${spec.bitsPerSample}`)
          .digest("hex");
        const result = {
          ok: true,
          exists: true,
          needsTranscode: true,
          codec: probe.codec,
          durationSeconds: probe.durationSeconds,
          ...spec,
          header,
          cacheHash
        };
        touchProbe(cacheKey, result);
        return result;
      })().finally(() => {
        pendingProbes.delete(cacheKey);
      });
      pendingProbes.set(cacheKey, pending);
    }
    return pending;
  }

  async function pruneCache() {
    if (!cacheDir || cachePruneRunning || stopped) return;
    cachePruneRunning = true;
    try {
      const entries = await fs.promises.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
      const files = [];
      let totalSize = 0;
      const cutoff = now() - 7 * 24 * 60 * 60 * 1000;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(cacheDir, entry.name);
        if (entry.name.endsWith(".part")) {
          const stat = await fs.promises.stat(full).catch(() => null);
          if (stat && now() - stat.mtimeMs > 120_000) {
            await fs.promises.rm(full, { force: true }).catch(() => undefined);
          }
          continue;
        }
        if (!entry.name.endsWith(".wav")) continue;
        const stat = await fs.promises.stat(full).catch(() => null);
        if (!stat) continue;
        if (stat.mtimeMs < cutoff) {
          await fs.promises.rm(full, { force: true }).catch(() => undefined);
          continue;
        }
        totalSize += stat.size;
        files.push({ full, size: stat.size, mtimeMs: stat.mtimeMs });
      }
      if (totalSize <= maxCacheBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of files) {
        if (totalSize <= maxCacheBytes * 0.85) break;
        await fs.promises.rm(item.full, { force: true }).catch(() => undefined);
        totalSize -= item.size;
      }
    } finally {
      cachePruneRunning = false;
    }
  }

  function serveCachedWav(req, res, cacheFile, totalBytes, parseRange) {
    const rangeHeader = String(req.headers.range || "");
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=300");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("method not allowed");
      return;
    }

    if (rangeHeader) {
      const range = parseRange(rangeHeader, totalBytes);
      if (!range) {
        res.writeHead(416, { "Content-Range": `bytes */${totalBytes}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${range.start}-${range.end}/${totalBytes}`,
        "Content-Length": range.end - range.start + 1
      });
      if (req.method === "HEAD") { res.end(); return; }
      const stream = fs.createReadStream(cacheFile, { ...range, highWaterMark: STREAM_HIGH_WATER_MARK });
      const cancel = () => stream.destroy();
      res.once("close", cancel);
      stream.once("close", () => res.removeListener("close", cancel));
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return;
    }

    res.writeHead(200, { "Content-Length": totalBytes });
    if (req.method === "HEAD") { res.end(); return; }
    const stream = fs.createReadStream(cacheFile, { highWaterMark: STREAM_HIGH_WATER_MARK });
    const cancel = () => stream.destroy();
    res.once("close", cancel);
    stream.once("close", () => res.removeListener("close", cancel));
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  }

  async function streamTranscodedMedia(req, res, filePath, options = {}) {
    const { forceTranscode = false, parseMediaByteRange, fallbackDirect } = options;
    const spec = await inspectTrack(filePath, { forceTranscode });

    if (res.writableEnded || res.destroyed) return;

    if (!spec.ok || !spec.needsTranscode) {
      if (spec.fallbackDirect && typeof fallbackDirect === "function") {
        fallbackDirect();
        return;
      }
      res.writeHead(spec.exists === false ? 404 : 422, { "content-type": "text/plain; charset=utf-8" });
      res.end(spec.error || "audio stream unavailable");
      return;
    }

    if (cacheDir) {
      const cachedPath = path.join(cacheDir, `${spec.cacheHash}.wav`);
      const cachedStat = await fs.promises.stat(cachedPath).catch(() => null);
      if (cachedStat?.isFile() && cachedStat.size === spec.totalBytes) {
        const ts = now() / 1000;
        void fs.promises.utimes(cachedPath, ts, ts).catch(() => undefined);
        serveCachedWav(req, res, cachedPath, spec.totalBytes, parseMediaByteRange);
        return;
      }
    }

    if (req.method === "OPTIONS") {
      res.setHeader("Accept-Ranges", "bytes");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("method not allowed");
      return;
    }

    const totalBytes = spec.totalBytes;
    const rangeHeader = String(req.headers.range || "");
    let start = 0;
    let end = totalBytes - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const range = parseMediaByteRange(rangeHeader, totalBytes);
      if (!range) {
        res.writeHead(416, { "Content-Range": `bytes */${totalBytes}` });
        res.end();
        return;
      }
      start = range.start;
      end = range.end;
      statusCode = 206;
    }

    const responseHeaders = {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=300",
      "Content-Length": end - start + 1
    };
    if (statusCode === 206) {
      responseHeaders["Content-Range"] = `bytes ${start}-${end}/${totalBytes}`;
    }

    res.writeHead(statusCode, responseHeaders);
    if (req.method === "HEAD") {
      res.end();
      return;
    }

    if (start < 44) {
      const headerSlice = spec.header.subarray(start, Math.min(44, end + 1));
      if (headerSlice.length) res.write(headerSlice);
      if (end < 44) {
        res.end();
        return;
      }
    }

    const ffmpegPath = getFfmpegPath();
    if (!ffmpegPath || !fileExists(ffmpegPath) || stopped) {
      res.destroy();
      return;
    }

    const pcmStart = Math.max(0, start - 44);
    const firstFrame = Math.floor(pcmStart / spec.blockAlign);
    let skipBytes = pcmStart % spec.blockAlign;
    const pcmBytesNeeded = end - Math.max(44, start) + 1;

    const shouldCacheFull = Boolean(cacheDir && start === 0 && end === totalBytes - 1 && totalBytes <= MAX_SINGLE_CACHE_FILE_BYTES);
    let cacheTempPath = "";
    let cacheFinalPath = "";
    let cacheFd = null;
    if (shouldCacheFull) {
      try {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        cacheFinalPath = path.join(cacheDir, `${spec.cacheHash}.wav`);
        cacheTempPath = path.join(cacheDir, `${spec.cacheHash}.${crypto.randomUUID()}.part`);
        cacheFd = fs.createWriteStream(cacheTempPath, { highWaterMark: STREAM_HIGH_WATER_MARK });
        cacheFd.on("error", () => {
          cacheFd = null;
          void fs.promises.rm(cacheTempPath, { force: true }).catch(() => undefined);
        });
        cacheFd.write(spec.header);
      } catch {
        cacheFd = null;
      }
    }

    const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
    if (firstFrame > 0) {
      args.push("-ss", (firstFrame / spec.sampleRate).toFixed(6));
    }
    args.push(
      "-i", filePath,
      "-vn", "-sn", "-dn",
      "-ac", String(spec.channels),
      "-ar", String(spec.sampleRate),
      "-f", spec.pcmFormat,
      "pipe:1"
    );

    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    activeProcesses.add(child);

    let pcmBytesSent = 0;
    let closed = false;
    let stderrText = "";

    const cleanupTempCache = () => {
      if (cacheFd) {
        const stream = cacheFd;
        cacheFd = null;
        try { stream.destroy(); } catch {}
      }
      if (cacheTempPath) {
        const temp = cacheTempPath;
        cacheTempPath = "";
        void fs.promises.rm(temp, { force: true }).catch(() => undefined);
      }
    };

    const shutdownChild = () => {
      if (closed) return;
      closed = true;
      activeProcesses.delete(child);
      try { child.kill(); } catch {}
    };

    res.once("close", () => {
      if (!res.writableFinished) cleanupTempCache();
      shutdownChild();
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrText.length < 1024) stderrText += chunk.toString();
    });

    child.stdout.on("data", (chunk) => {
      if (closed || res.destroyed || res.writableEnded) return;
      let slice = chunk;
      if (skipBytes > 0) {
        if (slice.length <= skipBytes) {
          skipBytes -= slice.length;
          return;
        }
        slice = slice.subarray(skipBytes);
        skipBytes = 0;
      }

      const remaining = pcmBytesNeeded - pcmBytesSent;
      if (remaining <= 0) {
        shutdownChild();
        return;
      }
      if (slice.length > remaining) {
        slice = slice.subarray(0, remaining);
      }

      pcmBytesSent += slice.length;
      if (cacheFd) cacheFd.write(slice);

      const ok = res.write(slice);
      if (pcmBytesSent >= pcmBytesNeeded) {
        shutdownChild();
        if (cacheFd) {
          const stream = cacheFd;
          const temp = cacheTempPath;
          const target = cacheFinalPath;
          cacheFd = null;
          cacheTempPath = "";
          stream.end(() => {
            void fs.promises.rename(temp, target)
              .then(() => pruneCache())
              .catch(() => fs.promises.rm(temp, { force: true }).catch(() => undefined));
          });
        }
        res.end();
        return;
      }
      if (!ok) {
        child.stdout.pause();
        res.once("drain", () => {
          if (!closed) child.stdout.resume();
        });
      }
    });

    child.once("error", () => {
      activeProcesses.delete(child);
      cleanupTempCache();
      if (!res.destroyed && !res.writableEnded) res.destroy();
    });

    child.once("close", (code) => {
      activeProcesses.delete(child);
      if (closed && res.writableEnded) return;
      closed = true;

      if (res.destroyed || res.writableEnded) {
        cleanupTempCache();
        return;
      }

      if (code !== 0 && pcmBytesSent === 0) {
        cleanupTempCache();
        if (stderrText) console.log("[localtify audio-engine ffmpeg error]", stderrText.trim());
        res.destroy();
        return;
      }

      const missing = pcmBytesNeeded - pcmBytesSent;
      if (missing > 0) {
        const zeroChunk = Buffer.alloc(Math.min(65536, missing));
        let left = missing;
        while (left > 0 && !res.destroyed) {
          const part = left >= zeroChunk.length ? zeroChunk : zeroChunk.subarray(0, left);
          res.write(part);
          if (cacheFd) cacheFd.write(part);
          left -= part.length;
        }
      }

      if (cacheFd) {
        const stream = cacheFd;
        const temp = cacheTempPath;
        const target = cacheFinalPath;
        cacheFd = null;
        cacheTempPath = "";
        stream.end(() => {
          void fs.promises.rename(temp, target)
            .then(() => pruneCache())
            .catch(() => fs.promises.rm(temp, { force: true }).catch(() => undefined));
        });
      }
      res.end();
    });
  }

  function stop() {
    stopped = true;
    for (const child of activeProcesses) {
      try { child.kill(); } catch {}
    }
    activeProcesses.clear();
    pendingProbes.clear();
  }

  return {
    inspectTrack,
    streamTranscodedMedia,
    pruneCache,
    stop,
    getActiveProcessCount: () => activeProcesses.size
  };
}

module.exports = {
  parseProbeOutput,
  choosePcmSpec,
  buildWavHeader,
  createAudioDecodeEngine
};
