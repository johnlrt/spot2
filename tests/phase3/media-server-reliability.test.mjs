import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { createMediaServerRuntime, MEDIA_TOKEN_MAX_ENTRIES, MEDIA_TOKEN_TTL_MS, parseMediaByteRange } =
  require(path.join(root, "electron", "runtime", "media-server.cjs"));
const { AUDIO_EXTENSIONS, isAudioFilePath } = require(path.join(root, "electron", "audio-formats.cjs"));
const { buildWavHeader, createAudioDecodeEngine, parseProbeOutput } =
  require(path.join(root, "electron", "runtime", "audio-engine.cjs"));
const { createMpvPlaybackEngine, resolveDefaultMpvPath } =
  require(path.join(root, "electron", "runtime", "mpv-engine.cjs"));
const { execFileSync } = require("node:child_process");

function makeRuntime(options = {}) {
  const handled = new Map();
  const fetched = [];
  const protocol = { handle(scheme, handler) { handled.set(scheme, handler); } };
  const runtime = createMediaServerRuntime({
    protocol,
    net: {
      async fetch(url) {
        fetched.push(url);
        return new Response("ok");
      }
    },
    getFileInfoCached(filePath) {
      try {
        const stat = fs.statSync(filePath);
        return { exists: true, isFile: stat.isFile(), size: stat.size, mtimeMs: stat.mtimeMs };
      } catch {
        return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
      }
    },
    fileExists: fs.existsSync,
    ...options
  });
  return { runtime, handled, fetched };
}

test("single-range parser handles suffix, open-ended, and unsatisfiable ranges", () => {
  assert.deepEqual(parseMediaByteRange("bytes=-4", 10), { start: 6, end: 9 });
  assert.deepEqual(parseMediaByteRange("bytes=-99", 10), { start: 0, end: 9 });
  assert.deepEqual(parseMediaByteRange("bytes=3-", 10), { start: 3, end: 9 });
  assert.deepEqual(parseMediaByteRange("bytes=3-99", 10), { start: 3, end: 9 });
  assert.deepEqual(parseMediaByteRange("bytes=2-4", 10), { start: 2, end: 4 });
  for (const invalid of ["bytes=-0", "bytes=-", "bytes=10-", "bytes=8-7", "bytes=0-1,3-4", "bytes=0-1junk", "items=0-1", "bytes=999999999999999999999-"]) {
    assert.equal(parseMediaByteRange(invalid, 10), null, invalid);
  }
  assert.equal(parseMediaByteRange("bytes=-2", 0), null);
});

test("fallback media protocol grants access only to registered audio or artwork tokens", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-protocol-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const music = path.join(dir, "song.mp3");
  const secret = path.join(dir, "secrets.txt");
  fs.writeFileSync(music, "example");
  fs.writeFileSync(secret, "private");
  const { runtime, handled, fetched } = makeRuntime();
  runtime.registerProtocol();
  const handler = handled.get("localtify-media");
  assert.equal(typeof handler, "function");

  const goodUrl = runtime.safeMediaUrl(music);
  assert.match(goodUrl, /^localtify-media:\/\/file\/[A-Za-z0-9_-]{24}$/);
  assert.equal((await handler({ url: goodUrl })).status, 200);
  assert.deepEqual(fetched, [pathToFileURL(music).toString()]);

  // Old Base64 path URLs and unregistered tokens must not be usable.
  assert.equal((await handler({ url: "localtify-media://file/" + Buffer.from(secret).toString("base64url") })).status, 404);
  assert.equal((await handler({ url: "localtify-media://file/" + "x".repeat(24) })).status, 404);
  assert.equal((await handler({ url: goodUrl + "?path=" + encodeURIComponent(secret) })).status, 404);
  assert.equal((await handler({ url: goodUrl.replace("://file/", "://evil/") })).status, 404);
  assert.equal(runtime.safeMediaUrl(secret), "", "non-media extensions cannot receive tokens");
  assert.equal(fetched.length, 1, "invalid requests must never reach net.fetch");

  runtime.clearTokens();
  assert.equal((await handler({ url: goodUrl })).status, 404);
});

test("media tokens refresh on use, expire when idle, and evict oldest entries at capacity", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-tokens-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const music = path.join(dir, "track.mp3");
  fs.writeFileSync(music, "abc");
  let clock = 1000;
  const { runtime, handled } = makeRuntime({ now: () => clock });
  runtime.registerProtocol();
  const handler = handled.get("localtify-media");

  const original = runtime.safeMediaUrl(music);
  assert.equal(runtime.safeMediaUrl(music), original, "normal reuse keeps a stable URL");
  clock += MEDIA_TOKEN_TTL_MS - 10;
  assert.equal(runtime.safeMediaUrl(music), original, "recently used tokens extend their lifetime");
  clock += 20;
  assert.equal((await handler({ url: original })).status, 200, "refreshed token remains valid");
  clock += MEDIA_TOKEN_TTL_MS + 1;
  assert.equal((await handler({ url: original })).status, 404, "idle token becomes invalid");
  const replacement = runtime.safeMediaUrl(music);
  assert.notEqual(replacement, original);

  // Distinct registered media files must not produce an unbounded token table.
  const first = runtime.safeMediaUrl(path.join(dir, "0.mp3"));
  const generated = [];
  const quick = makeRuntime({
    now: () => clock,
    fileExists: () => true,
    getFileInfoCached: () => ({ exists: true, isFile: true, size: 3, mtimeMs: 1000 })
  });
  quick.runtime.registerProtocol();
  for (let i = 0; i < MEDIA_TOKEN_MAX_ENTRIES + 5; i += 1) {
    generated.push(quick.runtime.safeMediaUrl(path.join(dir, "virtual-" + i + ".mp3")));
  }
  assert.equal((await quick.handled.get("localtify-media")({ url: generated[0] })).status, 404);
  assert.equal((await quick.handled.get("localtify-media")({ url: generated.at(-1) })).status, 200);
});

test("HTTP server serves correct GET and HEAD byte ranges", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-ranges-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const music = path.join(dir, "track.mp3");
  fs.writeFileSync(music, "0123456789");
  const { runtime } = makeRuntime();
  t.after(() => runtime.stop());
  assert.equal(await runtime.start(), true);
  const url = runtime.safeMediaUrl(music);

  const suffix = await fetch(url, { headers: { Range: "bytes=-4" } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), "bytes 6-9/10");
  assert.equal(await suffix.text(), "6789");

  const open = await fetch(url, { headers: { Range: "bytes=3-" } });
  assert.equal(open.status, 206);
  assert.equal(await open.text(), "3456789");

  const head = await fetch(url, { method: "HEAD", headers: { Range: "bytes=2-4" } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-range"), "bytes 2-4/10");
  assert.equal(head.headers.get("content-length"), "3");
  assert.equal(await head.text(), "");

  for (const bad of ["bytes=11-", "bytes=-0", "bytes=0-2,4-5", "bytes=9-8", "bytes=0-1oops"]) {
    const response = await fetch(url, { headers: { Range: bad } });
    assert.equal(response.status, 416, bad);
    assert.equal(response.headers.get("content-range"), "bytes */10");
    await response.arrayBuffer();
  }
  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(await full.text(), "0123456789");
  const forbiddenMethod = await fetch(url, { method: "POST" });
  assert.equal(forbiddenMethod.status, 405);
});

test("thumbnail cache refreshes media URLs and downloads shape the library once", () => {
  const main = fs.readFileSync(path.join(root, "electron", "main.cjs"), "utf8");
  const thumbnails = fs.readFileSync(path.join(root, "electron/runtime/thumbnail-runtime.cjs"), "utf8");
  const protocols = fs.readFileSync(path.join(root, "electron", "runtime", "protocols.cjs"), "utf8");
  assert.match(thumbnails, /const freshUrl = safeMediaUrl\(cached\)/);
  assert.match(thumbnails, /rememberCoverThumbnail\(key, cached\)/);
  assert.match(thumbnails, /coverThumbnailUrlCache\.size > COVER_THUMBNAIL_URL_CACHE_LIMIT/);
  assert.match(thumbnails, /invalidateFileInfo\(thumbnailPath\);[\s\S]{0,240}const url = safeMediaUrl\(thumbnailPath\)/);
  assert.match(thumbnails, /publish\(\{ source: safeMediaUrl\(filePath\), url, size \}\)/);
  assert.match(main, /webContents\.send\("covers:thumbnail-ready", payload\)/);
  assert.doesNotMatch(protocols, /bypassCSP\s*:\s*true/);

  const downloadsIpc = fs.readFileSync(path.join(root, "electron", "ipc", "downloads.cjs"), "utf8");
  const download = downloadsIpc.slice(downloadsIpc.indexOf('const runAudioDownload ='), downloadsIpc.indexOf('ipcRouter.handle("download:cancel"'));
  assert.equal((download.match(/listSongsShaped\(\)/g) || []).length, 2, "one success snapshot and one error fallback");
  assert.match(download, /importNewAudioFilesFromDirectory\(downloadFolder, \[\], \{ includeSongs: false \}\)/);

  const spotify = downloadsIpc.slice(downloadsIpc.indexOf('const runSpotifyDownloadBatch ='), downloadsIpc.indexOf('ipcRouter.handle("spotify-download-batch"'));
  assert.equal((spotify.match(/listSongsShaped\(\)/g) || []).length, 2, "one success snapshot and one error fallback");
});


test("all loopback media responses advertise CORS, including range and missing tokens", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-cors-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const music = path.join(dir, "test.mp3");
  fs.writeFileSync(music, "0123456789");
  const { runtime } = makeRuntime();
  t.after(() => runtime.stop());
  assert.equal(await runtime.start(), true);
  const url = runtime.safeMediaUrl(music);
  const missing = url.replace(/\/media\/[^?]+/, "/media/" + "z".repeat(24));
  for (const [target, options, status] of [
    [url, {}, 200],
    [url, { headers: { Range: "bytes=4-5" } }, 206],
    [url, { headers: { Range: "bytes=99-100" } }, 416],
    [missing, {}, 404],
    [url, { method: "OPTIONS" }, 204]
  ]) {
    const result = await fetch(target, options);
    assert.equal(result.status, status);
    assert.equal(result.headers.get("access-control-allow-origin"), "*");
    assert.equal(result.headers.get("cross-origin-resource-policy"), "cross-origin");
    await result.arrayBuffer();
  }
});

test("all audio creation paths configure anonymous CORS before setting src", () => {
  const app = fs.readFileSync(path.join(root, "src", "App.tsx"), "utf8");
  const engine = fs.readFileSync(path.join(root, "src", "features", "player", "engine", "htmlAudioEngine.ts"), "utf8");
  const preloader = app.slice(app.indexOf("// One cancellable warmup per playback/queue change"), app.indexOf("function getAutoCrossfadeSeconds"));
  assert.match(preloader, /nextAudioRef\.current = new Audio\(\);\s*nextAudioRef\.current\.crossOrigin = "anonymous";\s*nextAudioRef\.current\.preload/);
  const crossfade = fs.readFileSync(path.join(root, "src/features/player/crossfadePlayback.ts"), "utf8");
  assert.match(crossfade, /nextAudio\.crossOrigin = "anonymous";[\s\S]*?nextAudio\.src = playbackUrl\.url/);
  assert.match(engine, /this\.element\.crossOrigin = "anonymous";/);
});

test("stopping during pending listen settles the old start and allows a clean restart", async (t) => {
  const { runtime } = makeRuntime();
  t.after(() => runtime.stop());
  const first = runtime.start();
  assert.equal(runtime.start(), first);
  runtime.stop();
  assert.equal(await first, false);
  assert.equal(runtime.getPort(), 0);
  assert.equal(await runtime.start(), true);
  assert.ok(runtime.getPort() > 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(runtime.getPort() > 0, "old callbacks cannot clear the restarted server");
  runtime.stop();
  assert.equal(runtime.getPort(), 0);
});

test("abandoned loopback transfers close their source file streams", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-abort-"));
  const music = path.join(dir, "large.mp3");
  const descriptor = fs.openSync(music, "w");
  fs.ftruncateSync(descriptor, 64 * 1024 * 1024);
  fs.closeSync(descriptor);
  const { runtime } = makeRuntime();
  t.after(() => { runtime.stop(); fs.rmSync(dir, {recursive:true,force:true}); });
  const original = fs.createReadStream;
  let stream;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  t.mock.method(fs, "createReadStream", (...args) => {
    stream = original(...args);
    stream.once("close", resolveClosed);
    return stream;
  });
  assert.equal(await runtime.start(), true);
  const response = await fetch(runtime.safeMediaUrl(music), {headers:{Range:"bytes=0-"}});
  assert.equal(response.status,206);
  const reader=response.body.getReader();
  assert.equal((await reader.read()).done,false);
  await reader.cancel();
  let timeout;
  try { await Promise.race([closed,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error("abandoned stream remained open")),3000);})]); }
  finally {clearTimeout(timeout);}
  assert.ok(stream.destroyed);
  assert.ok(stream.bytesRead < 64 * 1024 * 1024);
});

test("universal audio format registry matches main process isAudioFile and rejects non-audio", () => {
  const main = fs.readFileSync(path.join(root, "electron", "main.cjs"), "utf8");
  const match = main.match(/function isAudioFile\(filePath\) \{([^}]+)\}/);
  assert.ok(match);
  const mainIsAudioFile = new Function("filePath", match[1]);

  for (const ext of AUDIO_EXTENSIONS) {
    const sample = `track${ext}`;
    assert.equal(isAudioFilePath(sample), true, `registry should accept ${sample}`);
    assert.equal(mainIsAudioFile(sample), true, `main isAudioFile should accept ${sample}`);
    assert.equal(mainIsAudioFile(sample.toUpperCase()), true, `main isAudioFile should accept uppercase ${sample}`);
  }
  for (const bad of ["archive.zip", "notes.txt", "player.exe", "cover.png"]) {
    assert.equal(isAudioFilePath(bad), false, bad);
    assert.equal(mainIsAudioFile(bad), false, bad);
  }
});

test("audio decode engine builds valid WAV headers, parses probes, and degrades safely without FFmpeg", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-audio-engine-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const aiff = path.join(dir, "sample.aiff");
  fs.writeFileSync(aiff, "FORM0000AIFF");

  const header = buildWavHeader({ sampleRate: 48000, channels: 2, bitsPerSample: 24, dataBytes: 14400 });
  assert.equal(header.length, 44);
  assert.equal(header.toString("ascii", 0, 4), "RIFF");
  assert.equal(header.toString("ascii", 8, 12), "WAVE");
  assert.equal(header.readUInt16LE(22), 2);
  assert.equal(header.readUInt32LE(24), 48000);
  assert.equal(header.readUInt16LE(34), 24);
  assert.equal(header.readUInt32LE(40), 14400);

  const parsed = parseProbeOutput("Duration: 00:03:21.50, start: 0.000000\nStream #0:0(eng): Audio: alac (alac / 0x63616C61), 44100 Hz, stereo, s16p, 912 kb/s");
  assert.equal(parsed.codec, "alac");
  assert.equal(parsed.sampleRate, 44100);
  assert.equal(parsed.channels, 2);
  assert.ok(Math.abs(parsed.durationSeconds - 201.5) < 0.01);

  const engine = createAudioDecodeEngine({
    getFfmpegPath: () => null,
    cacheDir: path.join(dir, "cache"),
    fileExists: fs.existsSync,
    getFileInfoCached: (filePath) => {
      try {
        const s = fs.statSync(filePath);
        return { exists: true, isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
      }
    }
  });

  const missing = await engine.inspectTrack(path.join(dir, "missing.ape"));
  assert.equal(missing.ok, false);
  assert.equal(missing.exists, false);

  const noFfmpeg = await engine.inspectTrack(aiff);
  assert.equal(noFfmpeg.ok, false);
  assert.equal(noFfmpeg.fallbackDirect, true);
  assert.equal(noFfmpeg.needsTranscode, false);
  engine.stop();
});

test("audio decode engine probes ALAC vs AAC and streams byte-range WAV via media server", async (t) => {
  let ffmpegPath = null;
  try {
    ffmpegPath = require("ffmpeg-static");
  } catch {
    ffmpegPath = null;
  }
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
      ffmpegPath = "ffmpeg";
    } catch {
      t.skip("No FFmpeg binary available for real decode integration test");
      return;
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-audio-engine-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const aiff = path.join(dir, "tone.aiff");
  const alac = path.join(dir, "tone-alac.m4a");
  const aac = path.join(dir, "tone-aac.m4a");
  const wv = path.join(dir, "tone.wv");

  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:a", "pcm_s16be", aiff]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:a", "alac", alac]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:a", "aac", aac]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:a", "wavpack", wv]);

  const cacheDir = path.join(dir, "cache");
  const audioEngine = createAudioDecodeEngine({
    getFfmpegPath: () => ffmpegPath,
    cacheDir,
    fileExists: (p) => p === "ffmpeg" || fs.existsSync(p),
    getFileInfoCached: (filePath) => {
      try {
        const s = fs.statSync(filePath);
        return { exists: true, isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
      }
    }
  });
  const { runtime } = makeRuntime({ audioEngine });
  t.after(() => runtime.stop());
  assert.equal(await runtime.start(), true);

  const aacProbe = await audioEngine.inspectTrack(aac);
  assert.equal(aacProbe.ok, true);
  assert.equal(aacProbe.needsTranscode, false);

  const alacProbe = await audioEngine.inspectTrack(alac);
  assert.equal(alacProbe.ok, true);
  assert.equal(alacProbe.needsTranscode, true);
  assert.equal(alacProbe.codec, "alac");

  const wvProbe = await audioEngine.inspectTrack(wv);
  assert.equal(wvProbe.ok, true);
  assert.equal(wvProbe.needsTranscode, true);

  const aiffUrl = runtime.safeMediaUrl(aiff);
  const fullRes = await fetch(aiffUrl);
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("content-type"), "audio/wav");
  assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
  const fullBuf = Buffer.from(await fullRes.arrayBuffer());
  assert.equal(fullBuf.toString("ascii", 0, 4), "RIFF");
  assert.equal(fullBuf.toString("ascii", 8, 12), "WAVE");
  assert.equal(fullBuf.length, Number(fullRes.headers.get("content-length")));

  const alacUrl = runtime.safeMediaUrl(alac, { transcode: true });
  const rangeRes = await fetch(alacUrl, { headers: { Range: "bytes=44-4095" } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-type"), "audio/wav");
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(rangeBuf.length, 4052);

  const badRange = await fetch(alacUrl, { headers: { Range: "bytes=999999999-" } });
  assert.equal(badRange.status, 416);
  await badRange.arrayBuffer();

  // Wait briefly for atomic cache rename and verify zero lingering FFmpeg child processes.
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(audioEngine.getActiveProcessCount(), 0);
  assert.ok(fs.readdirSync(cacheDir).some((name) => name.endsWith(".wav")));
});

test("mpv engine resolves paths safely and reports clear diagnostics when binary is missing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-mpv-resolve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const customMpv = path.join(dir, "custom-mpv.exe");
  const sampleWav = path.join(dir, "sample.wav");
  fs.writeFileSync(customMpv, "stub");
  fs.writeFileSync(sampleWav, "RIFF0000WAVE");

  const envFound = resolveDefaultMpvPath({
    env: { LOCALTIFY_MPV_PATH: customMpv, PATH: "" },
    resourcesPath: "",
    appRoot: dir,
    fileExists: fs.existsSync
  });
  assert.equal(envFound.source, "env");
  assert.equal(envFound.path, customMpv);

  const envMissing = resolveDefaultMpvPath({
    env: { LOCALTIFY_MPV_PATH: path.join(dir, "missing.exe"), PATH: "" },
    resourcesPath: "",
    appRoot: dir,
    fileExists: fs.existsSync
  });
  assert.equal(envMissing.source, "env-missing");
  assert.equal(envMissing.path, "");

  const engine = createMpvPlaybackEngine({
    resolveBinaryPath: () => ({ path: "", source: "missing" }),
    fileExists: fs.existsSync,
    isAudioFile: isAudioFilePath
  });

  const status = engine.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.engine, "mpv");
  assert.equal(status.available, false);
  assert.match(status.reason, /unavailable/i);

  const rel = await engine.load({ trackId: "t1", filePath: "relative.wav" });
  assert.equal(rel.ok, false);
  const missingFile = await engine.load({ trackId: "t2", filePath: path.join(dir, "nope.mp3") });
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.fileExists, false);
  await assert.rejects(() => engine.load({ trackId: "t3", filePath: sampleWav }), /unavailable/i);
  await engine.shutdown();
});

test("mpv engine JSON IPC supports Unicode paths, speed=1.0 invariant, 3-track gapless, rapid skip, errors, crash recovery, and clean shutdown", async (t) => {
  const resolved = resolveDefaultMpvPath({ appRoot: root, resourcesPath: "", fileExists: fs.existsSync });
  if (!resolved.path || !fs.existsSync(resolved.path)) {
    t.skip("Pinned mpv binary not staged at build/mpv; run npm run mpv:fetch first");
    return;
  }

  let ffmpegPath = null;
  try {
    ffmpegPath = require("ffmpeg-static");
  } catch {
    ffmpegPath = null;
  }
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    t.skip("No FFmpeg binary available for generating mpv audio test fixtures");
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-mpv-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const f1 = path.join(dir, "01 Тест музыка — track 01 (日本語).flac");
  const f2 = path.join(dir, "02 Second Track With Spaces.mp3");
  const f3 = path.join(dir, "03 Third Lossless.wav");
  const f4 = path.join(dir, "04 Tone.aiff");
  const f5 = path.join(dir, "05 Apple Lossless.m4a");
  const f6 = path.join(dir, "06 WavPack.wv");
  const corrupt = path.join(dir, "corrupt.flac");

  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.55", "-c:a", "flac", f1]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=523:duration=0.55", "-c:a", "libmp3lame", f2]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=659:duration=1.4", "-c:a", "pcm_s16le", f3]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=784:duration=0.35", "-c:a", "pcm_s16be", f4]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=0.35", "-c:a", "alac", f5]);
  execFileSync(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=987:duration=0.35", "-c:a", "wavpack", f6]);
  fs.writeFileSync(corrupt, "not a valid flac stream");

  const events = [];
  const engine = createMpvPlaybackEngine({
    resolveBinaryPath: () => resolved,
    fileExists: fs.existsSync,
    isAudioFile: isAudioFilePath,
    extraArgs: ["--ao=null"],
    onEvent: (event) => events.push(event)
  });
  t.after(async () => { await engine.shutdown(); });

  assert.equal(engine.getStatus().available, true);

  // 1) Launch, verify isolated config & speed=1.0 across formats/seek/Unicode + A -> B -> C -> D play state
  for (const [id, filePath] of [["u1", f1], ["fmt4", f4], ["fmt5", f5], ["fmt6", f6]]) {
    const loadEventsStart = events.length;
    const res = await engine.load({ trackId: id, filePath, speed: 1.0, volume: 0.75, paused: false });
    assert.equal(res.ok, true, `load ${id}`);
    assert.equal(engine.getActiveTrackId(), id);
    assert.equal(await engine.sendCommandForTest(["get_property", "pause"]), false, `pause must be false for ${id}`);
    assert.equal(await engine.sendCommandForTest(["get_property", "speed"]), 1);
    await engine.seek(0.15);
    assert.equal(await engine.sendCommandForTest(["get_property", "speed"]), 1);
    const spuriousPauses = events.slice(loadEventsStart).filter((e) => e.type === "pause" && e.value === true);
    assert.deepEqual(spuriousPauses, [], `no spurious pause=true events during unpaused load of ${id}`);
  }
  assert.equal(await engine.sendCommandForTest(["get_property", "vid"]), false);

  // 2) Command timeout / invalid IPC response test
  await assert.rejects(() => engine.sendCommandForTest(["get_property", "time-pos"], 1), /timeout|mpv/i);
  await assert.rejects(() => engine.sendCommandForTest(["nonexistent_mpv_cmd"]), /mpv error/i);

  // 3) 3 consecutive tracks: preloadNext chains 1 -> 2 -> 3 with single transition each and 1 final ended
  events.length = 0;
  let queuedThird = false;
  let resolveSeqDone;
  const seqDonePromise = new Promise((resolve) => { resolveSeqDone = resolve; });
  const origSeqCheck = () => {
    if (!queuedThird && events.some((e) => e.type === "gapless-advance" && e.toTrackId === "seq2")) {
      queuedThird = true;
      void engine.preloadNext({ trackId: "seq3", filePath: f3 }).catch(() => undefined);
    }
    if (events.some((e) => e.type === "ended" && e.trackId === "seq3")) {
      resolveSeqDone();
    }
  };
  const pollTimer = setInterval(origSeqCheck, 20);
  await engine.load({ trackId: "seq1", filePath: f1, speed: 1.0 });
  await engine.preloadNext({ trackId: "seq2", filePath: f2 });
  await Promise.race([
    seqDonePromise,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("Timed out waiting for 3-track mpv sequence")), 5000))
  ]).finally(() => clearInterval(pollTimer));
  // Brief quiet window to assert no duplicate trailing ended fires
  await new Promise((r) => setTimeout(r, 120));

  const seqAdvances = events.filter((e) => e.type === "gapless-advance").map((e) => [e.fromTrackId, e.toTrackId]);
  const seqEndeds = events.filter((e) => e.type === "ended").map((e) => e.trackId);
  assert.deepEqual(seqAdvances, [["seq1", "seq2"], ["seq2", "seq3"]]);
  assert.deepEqual(seqEndeds, ["seq3"]);
  assert.equal(await engine.sendCommandForTest(["get_property", "speed"]), 1);

  // 4) Rapid next/skip + manual stop mid-track never emit spurious ended
  events.length = 0;
  await engine.load({ trackId: "skip1", filePath: f1, speed: 1.0 });
  await engine.load({ trackId: "skip2", filePath: f2, speed: 1.0 });
  await engine.load({ trackId: "skip3", filePath: f3, speed: 1.0 });
  await new Promise((r) => setTimeout(r, 40));
  await engine.stop();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(events.filter((e) => e.type === "ended"), []);
  assert.equal(engine.getActiveTrackId(), "");

  // 5) Corrupt file error + recovery on subsequent valid load with speed=1.0
  events.length = 0;
  await engine.load({ trackId: "bad1", filePath: corrupt, speed: 1.0 });
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(events.some((e) => e.type === "error" && e.trackId === "bad1"), "corrupt file triggers track error event");
  const recovered = await engine.load({ trackId: "ok-after-err", filePath: f1, speed: 1.0 });
  assert.equal(recovered.ok, true);
  assert.equal(await engine.sendCommandForTest(["get_property", "speed"]), 1);

  // 5b) Repeat One uses mpv loop-file="inf": loops >= 3 cycles without ended/preload, manual Next keeps loop, disabling lets EOF finish
  events.length = 0;
  await engine.load({ trackId: "loop1", filePath: f3, speed: 1.0, paused: false, loopFile: true });
  assert.equal(await engine.sendCommandForTest(["get_property", "loop-file"]), "inf");
  const blockedPreload = await engine.preloadNext({ trackId: "loop-next-blocked", filePath: f1 });
  assert.equal(blockedPreload.ok, false);

  let loopWraps = 0;
  let prevPos = 0;
  let lastSeenIdx = 0;
  const loopDeadline = Date.now() + 6500;
  while (loopWraps < 3 && Date.now() < loopDeadline) {
    while (lastSeenIdx < events.length) {
      const ev = events[lastSeenIdx++];
      if (ev.type === "time-pos" && ev.trackId === "loop1") {
        if (prevPos > 0.3 && ev.value < prevPos - 0.15) loopWraps += 1;
        prevPos = ev.value;
      }
    }
    if (loopWraps < 3) await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(loopWraps >= 3, `expected >= 3 Repeat One cycles in mpv, saw ${loopWraps}`);
  assert.equal(engine.getActiveTrackId(), "loop1");
  assert.equal(await engine.sendCommandForTest(["get_property", "pause"]), false);
  assert.deepEqual(events.filter((e) => e.type === "ended"), []);

  // Manual Next under Repeat One switches track and keeps loop-file="inf"
  await engine.load({ trackId: "loop2", filePath: f4, speed: 1.0, paused: false });
  assert.equal(engine.getActiveTrackId(), "loop2");
  assert.equal(await engine.sendCommandForTest(["get_property", "loop-file"]), "inf");

  // Disabling Repeat One mid-song allows natural EOF
  events.length = 0;
  await engine.setLoopFile(false);
  assert.equal(await engine.sendCommandForTest(["get_property", "loop-file"]), false);
  const eofDeadline = Date.now() + 3000;
  while (!events.some((e) => e.type === "ended" && e.trackId === "loop2") && Date.now() < eofDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(events.some((e) => e.type === "ended" && e.trackId === "loop2"), "track ends normally after disabling Repeat One");

  // 6) Forced process crash emits crashed event and recovers on next load, then shutdown cleans up
  events.length = 0;
  await engine.sendCommandForTest(["quit"]).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(engine.hasRunningProcess(), false);
  const relaunched = await engine.load({ trackId: "reopen", filePath: f2, speed: 1.0 });
  assert.equal(relaunched.ok, true);
  assert.equal(await engine.sendCommandForTest(["get_property", "speed"]), 1);

  await engine.shutdown();
  assert.equal(engine.hasRunningProcess(), false);
  assert.equal(engine.hasIpcConnection(), false);
});
