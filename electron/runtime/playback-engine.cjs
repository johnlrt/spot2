const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { parseProbeOutput } = require("./audio-engine.cjs");

const PCM_SAMPLE_RATE = 48000;
const PCM_CHANNELS = 2;
const PCM_BYTES_PER_SAMPLE = 4;
const PCM_BYTES_PER_FRAME = PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;
const MAX_CONCURRENT_STREAMS = 3;
const MAX_PROBE_CACHE = 512;
const PROBE_TIMEOUT_MS = 8000;
const KILL_GRACE_MS = 800;

function createPlaybackEngine({
  getFfmpegPath,
  fileExists,
  getFileInfoCached,
  isAudioFile,
  probeAudioFile = null,
  maxConcurrentStreams = MAX_CONCURRENT_STREAMS
}) {
  if (typeof fileExists !== "function" || typeof isAudioFile !== "function") {
    throw new Error("playback engine requires fileExists and isAudioFile helpers");
  }

  const probeCache = new Map();
  const pendingProbes = new Map();
  const activeStreams = new Map();

  function touchProbe(key, value) {
    probeCache.delete(key);
    probeCache.set(key, value);
    while (probeCache.size > MAX_PROBE_CACHE) {
      const oldest = probeCache.keys().next().value;
      if (oldest === undefined) break;
      probeCache.delete(oldest);
    }
  }

  function resolveFfmpegPath() {
    const candidate = typeof getFfmpegPath === "function" ? getFfmpegPath() : null;
    if (!candidate || !fileExists(candidate)) return "";
    return candidate;
  }

  function runProbe(ffmpegPath, filePath) {
    if (typeof probeAudioFile === "function") {
      return Promise.resolve(probeAudioFile(filePath));
    }
    return new Promise((resolve) => {
      execFile(
        ffmpegPath,
        ["-hide_banner", "-nostdin", "-i", filePath],
        { windowsHide: true, timeout: PROBE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
        (_error, stdout, stderr) => {
          resolve(parseProbeOutput(`${stdout || ""}\n${stderr || ""}`));
        }
      );
    });
  }

  function terminateChild(child) {
    if (!child || child.killed) return;
    try { child.kill("SIGTERM"); } catch {}
    const timer = setTimeout(() => {
      try {
        if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
      } catch {}
    }, KILL_GRACE_MS);
    timer.unref?.();
  }

  function enforceStreamLimit() {
    const cap = Math.max(1, Number(maxConcurrentStreams) || MAX_CONCURRENT_STREAMS);
    while (activeStreams.size >= cap) {
      const oldestKey = activeStreams.keys().next().value;
      if (!oldestKey) break;
      const entry = activeStreams.get(oldestKey);
      activeStreams.delete(oldestKey);
      entry?.abort?.();
    }
  }

  function getStatus() {
    const ffmpegPath = resolveFfmpegPath();
    const available = Boolean(ffmpegPath);
    return {
      ok: true,
      engine: "localtify-pcm",
      available,
      sampleRate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      sampleFormat: "f32le",
      activeStreams: activeStreams.size,
      reason: available ? "" : "ffmpeg binary unavailable"
    };
  }

  async function openTrack(filePath) {
    const cleanPath = String(filePath || "").trim();
    if (!cleanPath || !path.isAbsolute(cleanPath)) {
      return { ok: false, engine: "localtify-pcm", fileExists: false, error: "invalid audio file path" };
    }
    if (!fileExists(cleanPath)) {
      return { ok: false, engine: "localtify-pcm", filePath: cleanPath, fileExists: false, error: "audio file not found" };
    }
    if (!isAudioFile(cleanPath)) {
      return { ok: false, engine: "localtify-pcm", filePath: cleanPath, fileExists: true, error: "unsupported audio file type" };
    }
    const ffmpegPath = resolveFfmpegPath();
    if (!ffmpegPath) {
      return { ok: false, engine: "localtify-pcm", filePath: cleanPath, fileExists: true, available: false, error: "ffmpeg binary unavailable" };
    }

    const info = typeof getFileInfoCached === "function" ? getFileInfoCached(cleanPath) : null;
    const versionKey = info ? `${cleanPath}|${Math.floor(info.mtimeMs || 0)}|${info.size || 0}` : cleanPath;
    let probe = probeCache.get(versionKey);
    if (!probe) {
      let pending = pendingProbes.get(versionKey);
      if (!pending) {
        pending = runProbe(ffmpegPath, cleanPath)
          .then((result) => {
            const normalized = {
              duration: Number.isFinite(result?.durationSeconds) ? result.durationSeconds : 0,
              sourceSampleRate: Number.isFinite(result?.sampleRate) ? result.sampleRate : PCM_SAMPLE_RATE,
              sourceChannels: Number.isFinite(result?.channels) ? result.channels : PCM_CHANNELS,
              codec: String(result?.codec || path.extname(cleanPath).slice(1).toLowerCase())
            };
            touchProbe(versionKey, normalized);
            return normalized;
          })
          .finally(() => {
            pendingProbes.delete(versionKey);
          });
        pendingProbes.set(versionKey, pending);
      }
      probe = await pending;
    } else {
      touchProbe(versionKey, probe);
    }

    return {
      ok: true,
      engine: "localtify-pcm",
      available: true,
      fileExists: true,
      filePath: cleanPath,
      duration: probe.duration,
      sampleRate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      sampleFormat: "f32le",
      sourceSampleRate: probe.sourceSampleRate,
      sourceChannels: probe.sourceChannels,
      codec: probe.codec
    };
  }

  function writePcmHeaders(res) {
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Localtify-Sample-Rate", String(PCM_SAMPLE_RATE));
    res.setHeader("X-Localtify-Channels", String(PCM_CHANNELS));
    res.setHeader("X-Localtify-Sample-Format", "f32le");
  }

  function streamPcm(req, res, filePath, { startSeconds = 0 } = {}) {
    const cleanPath = String(filePath || "").trim();
    if (!cleanPath || !path.isAbsolute(cleanPath) || !fileExists(cleanPath)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("media file not found");
      return;
    }
    if (!isAudioFile(cleanPath)) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("unsupported audio file type");
      return;
    }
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

    const ffmpegPath = resolveFfmpegPath();
    if (!ffmpegPath) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("ffmpeg decoder unavailable");
      return;
    }

    writePcmHeaders(res);
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }

    enforceStreamLimit();

    const safeStart = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
    const args = [
      "-hide_banner",
      "-loglevel", "error",
      "-nostdin",
      ...(safeStart > 0 ? ["-ss", safeStart.toFixed(6)] : []),
      "-i", cleanPath,
      "-vn",
      "-sn",
      "-dn",
      "-map", "0:a:0",
      "-acodec", "pcm_f32le",
      "-ar", String(PCM_SAMPLE_RATE),
      "-ac", String(PCM_CHANNELS),
      "-f", "f32le",
      "pipe:1"
    ];

    const streamKey = Symbol("pcm-stream");
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let settled = false;
    let headersWritten = false;
    let clientClosed = false;
    let stderrText = "";

    const cleanup = () => {
      if (settled) return;
      settled = true;
      activeStreams.delete(streamKey);
      req.removeListener("aborted", onClientClose);
      res.removeListener("close", onResponseClose);
      res.removeListener("drain", onResDrain);
      terminateChild(child);
    };

    const onClientClose = () => {
      clientClosed = true;
      cleanup();
    };

    const onResponseClose = () => {
      if (res.writableFinished) return;
      onClientClose();
    };

    const onResDrain = () => {
      if (!clientClosed && child.stdout && !child.stdout.destroyed) {
        child.stdout.resume();
      }
    };

    activeStreams.set(streamKey, {
      child,
      abort: () => {
        clientClosed = true;
        cleanup();
        if (!res.writableEnded) {
          if (!headersWritten && !res.headersSent) {
            res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
          }
          res.destroy();
        }
      }
    });

    req.once("aborted", onClientClose);
    res.once("close", onResponseClose);
    res.on("drain", onResDrain);

    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString("utf8");
      }
    });

    child.stdout.on("data", (chunk) => {
      if (clientClosed || res.writableEnded || res.destroyed) return;
      if (!headersWritten) {
        headersWritten = true;
        res.writeHead(200);
      }
      if (!res.write(chunk)) {
        child.stdout.pause();
      }
    });

    child.once("error", (error) => {
      cleanup();
      if (clientClosed || res.writableEnded || res.destroyed) return;
      if (!headersWritten && !res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(error?.message || "pcm decode failed");
      } else {
        res.destroy();
      }
    });

    child.once("close", (code) => {
      cleanup();
      if (clientClosed || res.writableEnded || res.destroyed) return;
      if (!headersWritten && !res.headersSent) {
        if (code === 0) {
          headersWritten = true;
          res.writeHead(200);
          res.end();
        } else {
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          res.end((stderrText || `ffmpeg exited with code ${code}`).trim());
        }
        return;
      }
      res.end();
    });
  }

  function stopAll() {
    for (const [key, entry] of activeStreams) {
      activeStreams.delete(key);
      entry?.abort?.();
    }
    pendingProbes.clear();
  }

  return {
    sampleRate: PCM_SAMPLE_RATE,
    channels: PCM_CHANNELS,
    bytesPerFrame: PCM_BYTES_PER_FRAME,
    getStatus,
    openTrack,
    streamPcm,
    stopAll,
    getActiveStreamCount: () => activeStreams.size
  };
}

module.exports = {
  PCM_SAMPLE_RATE,
  PCM_CHANNELS,
  PCM_BYTES_PER_SAMPLE,
  PCM_BYTES_PER_FRAME,
  MAX_CONCURRENT_STREAMS,
  createPlaybackEngine
};
