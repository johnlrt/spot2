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
const { createPlaybackEngine, PCM_SAMPLE_RATE, PCM_CHANNELS } =
  require(path.join(root, "electron", "runtime", "playback-engine.cjs"));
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

test("playback engine reports unavailable without FFmpeg and rejects invalid inputs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-pcm-engine-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wav = path.join(dir, "sample.wav");
  const txt = path.join(dir, "notes.txt");
  fs.writeFileSync(wav, "RIFF0000WAVE");
  fs.writeFileSync(txt, "plain text");

  const engine = createPlaybackEngine({
    getFfmpegPath: () => null,
    fileExists: fs.existsSync,
    getFileInfoCached: (p) => {
      try {
        const s = fs.statSync(p);
        return { exists: true, isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
      }
    },
    isAudioFile: isAudioFilePath
  });

  const status = engine.getStatus();
  assert.equal(status.ok, true);
  assert.equal(status.engine, "localtify-pcm");
  assert.equal(status.available, false);
  assert.equal(status.sampleRate, PCM_SAMPLE_RATE);
  assert.equal(status.channels, PCM_CHANNELS);

  const rel = await engine.openTrack("relative.wav");
  assert.equal(rel.ok, false);
  const missing = await engine.openTrack(path.join(dir, "missing.mp3"));
  assert.equal(missing.ok, false);
  assert.equal(missing.fileExists, false);
  const badType = await engine.openTrack(txt);
  assert.equal(badType.ok, false);
  const noFfmpeg = await engine.openTrack(wav);
  assert.equal(noFfmpeg.ok, false);
  assert.equal(noFfmpeg.available, false);
  engine.stopAll();
});

test("playback engine streams Float32 stereo PCM across formats with seek, auth, and abort cleanup", async (t) => {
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
      t.skip("No FFmpeg binary available for live PCM playback engine test");
      return;
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-pcm-engine-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fixtures = [
    ["flac", path.join(dir, "tone.flac"), ["-c:a", "flac"]],
    ["mp3", path.join(dir, "tone.mp3"), ["-c:a", "libmp3lame", "-b:a", "192k"]],
    ["wav", path.join(dir, "tone.wav"), ["-c:a", "pcm_s16le"]],
    ["aiff", path.join(dir, "tone.aiff"), ["-c:a", "pcm_s16be"]],
    ["alac", path.join(dir, "tone-alac.m4a"), ["-c:a", "alac"]],
    ["wv", path.join(dir, "tone.wv"), ["-c:a", "wavpack"]]
  ];

  for (const [, filePath, codecArgs] of fixtures) {
    execFileSync(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
      "-ar", "44100", "-ac", "2", ...codecArgs, filePath
    ]);
  }

  const playbackEngine = createPlaybackEngine({
    getFfmpegPath: () => ffmpegPath,
    fileExists: (p) => p === "ffmpeg" || fs.existsSync(p),
    getFileInfoCached: (filePath) => {
      try {
        const s = fs.statSync(filePath);
        return { exists: true, isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs };
      } catch {
        return { exists: false, isFile: false, size: 0, mtimeMs: 0 };
      }
    },
    isAudioFile: isAudioFilePath
  });

  const { runtime } = makeRuntime({ playbackEngine });
  t.after(() => runtime.stop());
  assert.equal(await runtime.start(), true);
  assert.equal(playbackEngine.getStatus().available, true);

  let fullFlacBytes = 0;
  for (const [label, filePath] of fixtures) {
    const opened = await playbackEngine.openTrack(filePath);
    assert.equal(opened.ok, true, `${label}: openTrack succeeded`);
    assert.equal(opened.sampleRate, 48000);
    assert.equal(opened.channels, 2);
    assert.ok(opened.duration > 0.9, `${label}: probed duration > 0.9s`);

    const pcmUrl = runtime.safePcmUrl(filePath);
    assert.match(pcmUrl, /\/pcm\//);
    const res = await fetch(pcmUrl);
    assert.equal(res.status, 200, `${label}: PCM stream returned 200`);
    assert.equal(res.headers.get("x-localtify-sample-rate"), "48000");
    assert.equal(res.headers.get("x-localtify-channels"), "2");
    assert.equal(res.headers.get("x-localtify-sample-format"), "f32le");

    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.length % 8, 0, `${label}: byte length aligned to 8-byte stereo f32le frames`);
    assert.ok(buf.length > 48000 * 8 * 0.8, `${label}: received substantial PCM audio`);

    const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    let peak = 0;
    for (let i = 0; i < Math.min(f32.length, 48000); i++) {
      const a = Math.abs(f32[i]);
      if (a > peak) peak = a;
    }
    assert.ok(peak > 0.05 && peak <= 1.1, `${label}: PCM waveform amplitude is valid (${peak})`);
    if (label === "flac") fullFlacBytes = buf.length;
  }

  // Seek offset test (&start=0.5 should return roughly half the frames)
  const flacPath = fixtures[0][1];
  const seekUrl = runtime.safePcmUrl(flacPath, 0.5);
  const seekRes = await fetch(seekUrl);
  assert.equal(seekRes.status, 200);
  const seekBuf = Buffer.from(await seekRes.arrayBuffer());
  assert.ok(seekBuf.length < fullFlacBytes * 0.75, "seek stream returned remaining tail");
  assert.ok(seekBuf.length > 48000 * 8 * 0.3, "seek stream has remaining audio");

  // Auth rejection and missing token rejection
  const forged = new URL(seekUrl);
  forged.searchParams.set("t", "bad-token");
  const denied = await fetch(forged);
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();

  const missingTokenUrl = new URL(seekUrl);
  missingTokenUrl.pathname = "/pcm/nonexistent-token-12345";
  const notFound = await fetch(missingTokenUrl);
  assert.equal(notFound.status, 404);
  await notFound.arrayBuffer();

  // Client abort cleanup + stopAll leaves 0 active FFmpeg processes
  const abortController = new AbortController();
  const longPcmRes = await fetch(runtime.safePcmUrl(flacPath), { signal: abortController.signal });
  const reader = longPcmRes.body.getReader();
  await reader.read();
  abortController.abort();
  await reader.cancel().catch(() => undefined);
  playbackEngine.stopAll();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(playbackEngine.getActiveStreamCount(), 0);
});
