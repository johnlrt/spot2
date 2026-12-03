import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

test("audio effects are typed and owned by the player runtime", () => {
  const settingsTypes = read("src/features/settings/settings.types.ts");
  const settingsDefaults = read("src/features/settings/settings.constants.ts");
  const runtime = read("src/features/player/audio/audioEffectRuntime.ts");
  const playerRuntime = read("src/features/player/usePlayerRuntime.ts");
  const app = read("src/App.tsx");

  assert.match(settingsTypes, /audioEffectMode:\s*AudioEffectMode/);
  assert.match(settingsTypes, /audioEffectAmount:\s*number/);
  assert.match(settingsTypes, /audioReverbAmount:\s*number/);
  assert.match(settingsDefaults, /audioEffectMode:\s*"normal"/);
  assert.match(settingsDefaults, /audioReverbAmount:\s*38/);

  assert.match(runtime, /class AudioEffectRuntime/);
  assert.match(runtime, /source\.connect\(this\.dryGain\)/);
  assert.match(runtime, /source\.connect\(this\.delay\)/);
  assert.match(runtime, /this\.feedback\.connect\(this\.delay\)/);
  assert.match(runtime, /requestedReverb/);

  assert.match(playerRuntime, /new AudioEffectRuntime\(\)/);
  assert.match(playerRuntime, /audioEffectRuntimeRef/);
  assert.doesNotMatch(app, /import \{ AudioEffectRuntime \}/);
  assert.doesNotMatch(app, /new AudioEffectRuntime\(\)/);
  assert.match(app, /audioEffectRuntimeRef/);
  assert.match(app, /effectiveVolumeRef/);
  assert.doesNotMatch(app, /beatAudioContextRef|audioEffectDryGainRef|audioEffectWetGainRef|audioEffectDelayRef|audioEffectFeedbackGainRef|audioEffectFilterRef/);
});

test("focus and visibility repairs use the latest playback callback", () => {
  const lifecycle = read("src/app/runtime/useAppLifecycleRuntime.ts");
  assert.match(lifecycle, /useLayoutEffect\(\(\) => \{/);
  assert.match(lifecycle, /repairPlaybackAfterAppReturnsRef\.current\s*=\s*repairPlaybackAfterAppReturns/);
  assert.match(lifecycle, /repairPlaybackAfterAppReturnsRef\.current\(reason\)/);
});

test("slowed plus reverb is a real playback setting instead of dead App state", () => {
  const playbackSettings = read("src/features/settings/categories/PlaybackSettings.tsx");
  const app = read("src/App.tsx");
  assert.match(playbackSettings, /value: "daycore" as AudioEffectMode, label: "Slowed \+ reverb"/);
  assert.match(playbackSettings, /audioReverbAmount/);
  assert.doesNotMatch(app, /function getAudioReverbAmount\(\)\s*\{\s*return 0/);
  assert.doesNotMatch(app, /\(settings as any\)\.audioEffectMode/);
});

test("Web Audio does not attach a silent suspended graph or close on StrictMode replay", () => {
  const fx = read("src/features/player/audio/audioEffectRuntime.ts");
  const hook = read("src/features/player/usePlayerRuntime.ts");
  const app = read("src/App.tsx");
  assert.match(fx, /this\.context\.state !== "running"/);
  assert.match(hook, /audioEffectMountGenerationRef\.current !== mountGeneration/);
  assert.match(hook, /queueMicrotask\(/);
  assert.doesNotMatch(app, /function disposeAudioEngine\(/);
});

test("incoming track ignores stale play and old outgoing pause events", () => {
  const element = read("src/features/player/components/PlaybackAudioElement.tsx");
  const app = read("src/App.tsx");
  assert.match(element, /if \(!pendingPlayRef\.current\) return;/);
  assert.match(app, /pendingPlayRef\.current && \["loading", "ready"\]/);
});

test("suspended Web Audio must not intercept audible HTML audio before resuming", async () => {
  let sourceConnections = 0;
  const node = () => ({ connect() {}, disconnect() {} });
  const param = () => ({ value: 0, cancelScheduledValues() {}, setTargetAtTime(value) { this.value = value; } });
  class FakeAudioContext {
    state = "suspended";
    currentTime = 0;
    destination = node();
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createMediaElementSource() { sourceConnections++; return node(); }
    createGain() { return { ...node(), gain: param() }; }
    createDelay() { return { ...node(), delayTime: param() }; }
    createBiquadFilter() { return { ...node(), frequency: param(), Q: param() }; }
  }
  const source = read("src/features/player/audio/audioEffectRuntime.ts");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function("exports", "require", "window", output)(
    exports,
    () => ({ clampFinite: (value, min, max) => Math.max(min, Math.min(max, value)) }),
    { AudioContext: FakeAudioContext }
  );
  const runtime = new exports.AudioEffectRuntime();
  let pitchWrites = 0;
  let pitch = true;
  const audio = { playbackRate: 1, get preservesPitch() { return pitch; }, set preservesPitch(value) { pitchWrites++; pitch = value; } };
  assert.equal(runtime.peekAnalyser(), null, "peekAnalyser must not attach MediaElementAudioSourceNode when idle");
  assert.equal(sourceConnections, 0);
  const profile = { mode: "daycore", baseRate: 1, reverbAmount: 40 };
  runtime.apply(audio, profile);
  assert.equal(sourceConnections, 0, "a suspended context must not intercept sound");
  await Promise.resolve();
  runtime.apply(audio, profile);
  assert.equal(sourceConnections, 1, "once resumed, the effects graph connects exactly once");
  runtime.apply(audio, profile);
  assert.equal(sourceConnections, 1, "reusing effects does not create another media source");
  assert.equal(pitchWrites, 1, "unchanged pitch must not reconfigure the audio pipeline");
  const standby = { playbackRate: 1, preservesPitch: true };
  runtime.applyTransport(standby, profile);
  assert.equal(sourceConnections, 1, "standby playback must not detach the active graph");
  assert.equal(standby.preservesPitch, false);
  assert.ok(standby.playbackRate < 1);
  runtime.dispose();
});

test("AudioEffectRuntime keeps normal playback off Web Audio and disconnects wet loop when reverb turns off", async () => {
  let sourceConnections = 0;
  let delayDisconnects = 0;
  const node = (onDisconnect) => ({ connect() {}, disconnect() { onDisconnect?.(); } });
  const param = () => ({ value: 0, cancelScheduledValues() {}, setTargetAtTime(value) { this.value = value; } });
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = node();
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createMediaElementSource() { sourceConnections++; return node(); }
    createGain() { return { ...node(), gain: param() }; }
    createDelay() { return { ...node(() => delayDisconnects++), delayTime: param() }; }
    createBiquadFilter() { return { ...node(), frequency: param(), Q: param() }; }
    createAnalyser() { return { ...node(), fftSize: 128, smoothingTimeConstant: 0.88, frequencyBinCount: 64 }; }
  }
  const source = read("src/features/player/audio/audioEffectRuntime.ts");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function("exports", "require", "window", output)(
    exports,
    () => ({ clampFinite: (value, min, max) => Math.max(min, Math.min(max, value)) }),
    { AudioContext: FakeAudioContext }
  );
  const runtime = new exports.AudioEffectRuntime();
  const audio = { playbackRate: 1, preservesPitch: true };
  runtime.apply(audio, { mode: "normal", baseRate: 1, reverbAmount: 0 });
  assert.equal(sourceConnections, 0, "normal mode keeps native HTMLAudio output");
  assert.equal(runtime.peekAnalyser(), null);

  runtime.apply(audio, { mode: "daycore", baseRate: 1, reverbAmount: 40 });
  assert.equal(sourceConnections, 1);
  assert.ok(runtime.peekAnalyser(), "peekAnalyser exposes analyser once DSP graph is active");

  runtime.apply(audio, { mode: "normal", baseRate: 1, reverbAmount: 0 });
  assert.ok(delayDisconnects >= 1, "switching back to normal disconnects the wet reverb feedback loop");
  runtime.dispose();
});

test("electron main guards settings:save and updateNativeMediaState against redundant OS calls", () => {
  const main = read("electron/main.cjs");
  assert.match(main, /Boolean\(previous\.startWithWindows\) !== Boolean\(settings\.startWithWindows\)/);
  assert.match(main, /if \(trayChanged\) updateTrayMenu\(\)/);
  assert.match(main, /if \(taskbarChanged\) updateTaskbarButtons\(\)/);
});

test("native pause and stop cancel the secondary audio first", () => {
  const app = read("src/App.tsx");
  assert.match(app, /function stopPlaybackFromNative\(\) \{\s*stopCrossfadeAuto\(\);\s*playbackTransitionRef\.current\.requestPause\(\)/);
  assert.match(app, /function pauseAudioSmooth\(\) \{\s*stopCrossfadeAuto\(\);\s*playbackTransitionRef\.current\.requestPause\(\)/);
  assert.match(app, /if \(command\.type === "pause"\) \{ stopCrossfadeAuto\(\);/);
});

test("stale media pause/play events are ignored when current element state disagrees", () => {
  const app = read("src/App.tsx");
  assert.match(app, /handleAudioPause\(\) \{\s*if \(audioRef\.current && !audioRef\.current\.paused\) return;/);
  assert.match(app, /handlePlaying\(\) \{\s*if \(audioRef\.current\?\.paused\) return;/);
});

test("focus repair does not resurrect audio after a newer pause or track switch", () => {
  const app = read("src/App.tsx");
  const repair = app.slice(app.indexOf("function repairPlaybackAfterAppReturns"), app.indexOf("useAppLifecycleRuntime({"));
  assert.match(repair, /!audio.paused/);
  assert.match(repair, /isCurrent\(repairGeneration, song.id\)/);
  assert.match(repair, /phase === "paused"\) audio\.pause\(\)/);
  assert.doesNotMatch(repair, /applyPlaybackRateSettings|setAudioElementVolume|syncAudioEffectGraph|currentTime\s*=/);
});

test("MpvPlaybackEngine correlates generations, preserves speed=1.0, handles 3-track/skip flows, and falls back once cleanly", async () => {
  const source = read("src/features/player/engine/mpvPlaybackEngine.ts");
  const fxSource = read("src/features/player/audio/audioEffectRuntime.ts");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const fxJs = ts.transpileModule(fxSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const fxMod = { exports: {} };
  new Function("module", "exports", "require", fxJs)(
    fxMod,
    fxMod.exports,
    () => ({ clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) })
  );

  const mod = { exports: {} };
  new Function("module", "exports", "require", js)(
    mod,
    mod.exports,
    (id) => id.includes("audioEffectRuntime") ? fxMod.exports : { clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) }
  );
  const { MpvPlaybackEngine } = mod.exports;

  const commands = [];
  let emitEvent = () => undefined;
  let gen = 0;
  const bridge = {
    mpvStatus: async () => ({ ok: true, engine: "mpv", available: true, running: true }),
    mpvCommand: async (payload) => {
      commands.push(payload);
      if (payload.action === "load") return { ok: true, trackId: payload.trackId, generation: ++gen, speed: payload.speed };
      return { ok: true };
    },
    onMpvEvent: (cb) => {
      emitEvent = cb;
      return () => { emitEvent = () => undefined; };
    }
  };

  let endedCount = 0;
  let fallbackReasons = [];
  let gaplessAdvances = [];
  const engine = new MpvPlaybackEngine({
    onEnded: () => { endedCount += 1; },
    onGaplessAdvance: (d) => gaplessAdvances.push(d),
    onFallbackToHtmlAudio: (r) => fallbackReasons.push(r)
  }, bridge);
  const audio = engine.asMediaElement();

  // Normal effects never compound speed
  engine.applyEffects({ mode: "nightcore", baseRate: 1, effectAmount: 50, reverbAmount: 0 });
  engine.applyEffects({ mode: "normal", baseRate: 1, effectAmount: 50, reverbAmount: 0 });
  assert.equal(audio.playbackRate, 1);

  engine.registerTrackUrl("http://127.0.0.1:9/media/1", { songId: "s1", filePath: "C:\\Music\\track 1.flac", duration: 120 });
  engine.registerTrackUrl("http://127.0.0.1:9/media/2", { songId: "s2", filePath: "C:\\Music\\track 2.flac", duration: 130 });
  engine.registerTrackUrl("http://127.0.0.1:9/media/3", { songId: "s3", filePath: "C:\\Music\\track 3.flac", duration: 140 });

  audio.src = "http://127.0.0.1:9/media/1";
  await audio.play();
  const load1 = commands.find((c) => c.action === "load" && c.trackId === "s1");
  assert.equal(load1.speed, 1);
  assert.equal(load1.paused, false);

  // Rapid skip to s2 -> stale event from s1 (gen=1) must be ignored
  audio.src = "http://127.0.0.1:9/media/2";
  await new Promise((r) => setTimeout(r, 10));
  emitEvent({ type: "ended", trackId: "s1", generation: 1 });
  emitEvent({ type: "time-pos", trackId: "s1", generation: 1, value: 99 });
  assert.equal(endedCount, 0);
  assert.equal(audio.currentTime, 0);

  // Gapless advance s2 -> s3, then single EOF on s3
  await engine.preloadNext({ songId: "s3", filePath: "C:\\Music\\track 3.flac", duration: 140 });
  emitEvent({ type: "gapless-advance", fromTrackId: "s2", toTrackId: "s3", trackId: "s3", generation: gen + 1 });
  assert.equal(gaplessAdvances.length, 1);
  assert.equal(engine.getActiveSongId(), "s3");
  emitEvent({ type: "ended", trackId: "s3", generation: gen + 1 });
  assert.equal(endedCount, 1);

  // Crash triggers fallback exactly once and stops mpv
  emitEvent({ type: "crashed", reason: "pipe broken" });
  emitEvent({ type: "crashed", reason: "second crash" });
  assert.deepEqual(fallbackReasons, ["pipe broken"]);
  assert.equal(engine.isDegraded(), true);
  assert.ok(commands.some((c) => c.action === "stop"));
  engine.destroy();
});

test("PlaybackSettings disables incompatible DSP/crossfade controls when mpv backend is active", () => {
  const playbackSettings = read("src/features/settings/categories/PlaybackSettings.tsx");
  assert.match(playbackSettings, /window\.localitfy\.mpvStatus/);
  assert.match(playbackSettings, /disabled=\{mpvActive\}/);
  assert.match(playbackSettings, /disabled=\{mpvActive \|\| !settings\.crossfadeEnabled\}/);
});
