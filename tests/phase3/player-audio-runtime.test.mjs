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

test("MpvPlaybackEngine starts A -> B -> C -> D on every selection, ignores stale pause echoes, and HtmlAudioEngine switches cleanly", async () => {
  const mpvSource = read("src/features/player/engine/mpvPlaybackEngine.ts");
  const fxSource = read("src/features/player/audio/audioEffectRuntime.ts");
  const htmlSource = read("src/features/player/engine/htmlAudioEngine.ts");

  const fxJs = ts.transpileModule(fxSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const fxMod = { exports: {} };
  new Function("module", "exports", "require", fxJs)(
    fxMod,
    fxMod.exports,
    () => ({ clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) })
  );

  const mpvJs = ts.transpileModule(mpvSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mpvMod = { exports: {} };
  new Function("module", "exports", "require", mpvJs)(
    mpvMod,
    mpvMod.exports,
    (id) => id.includes("audioEffectRuntime") ? fxMod.exports : { clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) }
  );
  const { MpvPlaybackEngine } = mpvMod.exports;

  const commands = [];
  let emitEvent = () => undefined;
  let gen = 0;
  let releasePendingLoad = null;
  let notifyLoadHeld = null;
  let holdNextLoad = false;

  const bridge = {
    mpvStatus: async () => ({ ok: true, engine: "mpv", available: true, running: true }),
    mpvCommand: async (payload) => {
      commands.push(payload);
      if (payload.action === "load") {
        const currentGen = ++gen;
        if (holdNextLoad) {
          holdNextLoad = false;
          await new Promise((resolve) => {
            releasePendingLoad = resolve;
            notifyLoadHeld?.();
            notifyLoadHeld = null;
          });
        }
        return { ok: true, trackId: payload.trackId, generation: currentGen, speed: payload.speed };
      }
      return { ok: true };
    },
    onMpvEvent: (cb) => {
      emitEvent = cb;
      return () => { emitEvent = () => undefined; };
    }
  };

  let pauseEvents = 0;
  let playEvents = 0;
  const engine = new MpvPlaybackEngine({
    onPlay: () => { playEvents += 1; },
    onPause: () => { pauseEvents += 1; }
  }, bridge);
  const audio = engine.asMediaElement();

  for (const id of ["a", "b", "c", "d"]) {
    engine.registerTrackUrl(`http://127.0.0.1:9/media/${id}`, { songId: id, filePath: `C:\\Music\\${id}.flac`, duration: 120 });
  }

  // Sequential A -> B -> C -> D: each load receives paused=false, and stale mpv pause=true echoes are ignored
  for (const id of ["a", "b", "c", "d"]) {
    audio.src = `http://127.0.0.1:9/media/${id}`;
    await audio.play();
    emitEvent({ type: "pause", trackId: id, generation: gen, value: true });
    assert.equal(audio.paused, false, `track ${id} must remain unpaused`);
    assert.equal(pauseEvents, 0, `stale pause echo must not fire for ${id}`);
    assert.equal(engine.getActiveSongId(), id);
  }
  assert.deepEqual(
    commands.filter((c) => c.action === "load").map((c) => [c.trackId, c.paused]),
    [["a", false], ["b", false], ["c", false], ["d", false]]
  );

  // Repeat click while playing does not send a redundant load; pausing then calling play resumes same track
  const loadsBeforeRepeat = commands.filter((c) => c.action === "load").length;
  audio.src = "http://127.0.0.1:9/media/d";
  await audio.play();
  assert.equal(commands.filter((c) => c.action === "load").length, loadsBeforeRepeat);
  audio.pause();
  assert.equal(audio.paused, true);
  assert.equal(pauseEvents, 1);
  const playEventsBeforeResume = playEvents;
  await audio.play();
  assert.equal(audio.paused, false);
  assert.ok(playEvents > playEventsBeforeResume);

  // Selecting track C while track A is still loading cancels A and lands on C cleanly
  holdNextLoad = true;
  const heldPromise = new Promise((resolve) => { notifyLoadHeld = resolve; });
  audio.src = "http://127.0.0.1:9/media/a";
  const loadA = audio.play();
  await heldPromise;
  audio.src = "http://127.0.0.1:9/media/c";
  const loadC = audio.play();
  releasePendingLoad?.();
  await Promise.all([loadA, loadC]);
  assert.equal(engine.getActiveSongId(), "c");
  assert.equal(audio.paused, false);
  engine.destroy();

  // HtmlAudioEngine fallback A -> B -> C -> D switches src and plays each track cleanly
  const htmlJs = ts.transpileModule(htmlSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const htmlMod = { exports: {} };
  new Function("module", "exports", "require", htmlJs)(
    htmlMod,
    htmlMod.exports,
    () => ({ clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) })
  );
  const { HtmlAudioEngine } = htmlMod.exports;

  const listeners = new Map();
  const playedUrls = [];
  const fakeElement = {
    src: "",
    paused: true,
    ended: false,
    currentTime: 0,
    duration: 100,
    volume: 1,
    muted: false,
    playbackRate: 1,
    crossOrigin: "",
    preload: "",
    error: null,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => listeners.get(ev)?.delete(fn),
    load: () => {
      // Simulate Chromium firing native pause when src swaps on a playing audio element
      fakeElement.paused = true;
      for (const fn of listeners.get("pause") || []) fn();
    },
    play: async () => {
      fakeElement.paused = false;
      playedUrls.push(fakeElement.src);
      for (const fn of listeners.get("play") || []) fn();
    },
    pause: () => {
      fakeElement.paused = true;
      for (const fn of listeners.get("pause") || []) fn();
    }
  };

  const htmlEngine = new HtmlAudioEngine(fakeElement);
  for (const id of ["a", "b", "c", "d"]) {
    const url = `http://127.0.0.1:9/media/${id}`;
    htmlEngine.load({ songId: id, url, duration: 100 });
    await htmlEngine.play();
    assert.equal(fakeElement.paused, false);
  }
  assert.deepEqual(playedUrls, [
    "http://127.0.0.1:9/media/a",
    "http://127.0.0.1:9/media/b",
    "http://127.0.0.1:9/media/c",
    "http://127.0.0.1:9/media/d"
  ]);
  htmlEngine.destroy();
});

test("Repeat One loops >= 3 cycles on both MpvPlaybackEngine and HtmlAudioEngine fallback, preserves mode on Next, and allows advancing once off", async () => {
  const mpvSource = read("src/features/player/engine/mpvPlaybackEngine.ts");
  const fxSource = read("src/features/player/audio/audioEffectRuntime.ts");
  const htmlSource = read("src/features/player/engine/htmlAudioEngine.ts");
  const coordSource = read("src/features/player/engine/playbackTransitionCoordinator.ts");

  const fxJs = ts.transpileModule(fxSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const fxMod = { exports: {} };
  new Function("module", "exports", "require", fxJs)(
    fxMod,
    fxMod.exports,
    () => ({ clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) })
  );

  const mpvJs = ts.transpileModule(mpvSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mpvMod = { exports: {} };
  new Function("module", "exports", "require", mpvJs)(
    mpvMod,
    mpvMod.exports,
    (id) => id.includes("audioEffectRuntime") ? fxMod.exports : { clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) }
  );
  const { MpvPlaybackEngine } = mpvMod.exports;

  // Part 1: MpvPlaybackEngine Repeat One
  const mpvCommands = [];
  let emitMpvEvent = () => undefined;
  let mpvGen = 0;
  const mpvBridge = {
    mpvStatus: async () => ({ ok: true, engine: "mpv", available: true, running: true }),
    mpvCommand: async (payload) => {
      mpvCommands.push(payload);
      if (payload.action === "load") return { ok: true, trackId: payload.trackId, generation: ++mpvGen, speed: payload.speed };
      return { ok: true };
    },
    onMpvEvent: (cb) => {
      emitMpvEvent = cb;
      return () => { emitMpvEvent = () => undefined; };
    }
  };

  let mpvEndedCount = 0;
  const mpvEngine = new MpvPlaybackEngine({ onEnded: () => { mpvEndedCount += 1; } }, mpvBridge);
  const mpvAudio = mpvEngine.asMediaElement();
  mpvEngine.registerTrackUrl("http://127.0.0.1:9/media/t1", { songId: "t1", filePath: "C:\\Music\\t1.flac", duration: 100 });
  mpvEngine.registerTrackUrl("http://127.0.0.1:9/media/t2", { songId: "t2", filePath: "C:\\Music\\t2.flac", duration: 100 });

  mpvEngine.setLoopFile(true);
  mpvAudio.src = "http://127.0.0.1:9/media/t1";
  await mpvAudio.play();

  const firstLoad = mpvCommands.find((c) => c.action === "load" && c.trackId === "t1");
  assert.equal(firstLoad.loopFile, true);
  // Gapless preloadNext must not queue t2 while Repeat One is active
  assert.equal(await mpvEngine.preloadNext({ songId: "t2", filePath: "C:\\Music\\t2.flac", duration: 100 }), false);
  assert.equal(mpvCommands.some((c) => c.action === "preloadNext"), false);

  // Manual Next keeps Repeat One enabled and loads t2 with loopFile=true
  mpvAudio.src = "http://127.0.0.1:9/media/t2";
  await mpvAudio.play();
  const secondLoad = mpvCommands.find((c) => c.action === "load" && c.trackId === "t2");
  assert.equal(secondLoad.loopFile, true);
  assert.equal(mpvEngine.getActiveSongId(), "t2");

  // Disabling Repeat One mid-track sends setLoopFile=false, allows preloadNext & normal EOF
  mpvEngine.setLoopFile(false);
  assert.ok(mpvCommands.some((c) => c.action === "setLoopFile" && c.loopFile === false));
  assert.equal(await mpvEngine.preloadNext({ songId: "t1", filePath: "C:\\Music\\t1.flac", duration: 100 }), true);
  emitMpvEvent({ type: "ended", trackId: "t2", generation: mpvGen });
  assert.equal(mpvEndedCount, 1);

  // Seeking + playing after EOF reloads t2 cleanly instead of calling bare play on idle mpv
  const loadCountBeforeReplay = mpvCommands.filter((c) => c.action === "load").length;
  mpvAudio.currentTime = 0;
  await mpvAudio.play();
  assert.equal(mpvCommands.filter((c) => c.action === "load").length, loadCountBeforeReplay + 1);
  mpvEngine.destroy();

  // Part 2: HTML-audio fallback Repeat One (3 consecutive natural ended cycles -> restart at 0 -> Next keeps Repeat One -> Off advances)
  const htmlJs = ts.transpileModule(htmlSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const htmlMod = { exports: {} };
  new Function("module", "exports", "require", htmlJs)(
    htmlMod,
    htmlMod.exports,
    () => ({ clampFinite: (v, min, max) => Math.max(min, Math.min(max, v)) })
  );
  const { HtmlAudioEngine } = htmlMod.exports;

  const coordJs = ts.transpileModule(coordSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const coordMod = { exports: {} };
  new Function("module", "exports", coordJs)(coordMod, coordMod.exports);
  const { PlaybackTransitionCoordinator } = coordMod.exports;

  const htmlListeners = new Map();
  const plays = [];
  const fakeEl = {
    src: "",
    paused: true,
    ended: false,
    currentTime: 0,
    duration: 10,
    volume: 1,
    muted: false,
    playbackRate: 1,
    crossOrigin: "",
    preload: "",
    error: null,
    addEventListener: (ev, fn) => {
      if (!htmlListeners.has(ev)) htmlListeners.set(ev, new Set());
      htmlListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => htmlListeners.get(ev)?.delete(fn),
    load: () => {
      fakeEl.paused = true;
      fakeEl.ended = false;
    },
    play: async () => {
      fakeEl.paused = false;
      fakeEl.ended = false;
      plays.push({ src: fakeEl.src, startAt: fakeEl.currentTime });
    },
    pause: () => {
      fakeEl.paused = true;
    }
  };

  const coordinator = new PlaybackTransitionCoordinator();
  const htmlEngine = new HtmlAudioEngine(fakeEl);
  let repeatMode = "one";
  let activeId = "track-a";
  const trackOrder = ["track-a", "track-b"];

  async function restartForRepeatOne() {
    const g = coordinator.requestPlay(activeId);
    htmlEngine.seek(0);
    await htmlEngine.play();
    assert.equal(coordinator.isCurrent(g, activeId), true);
    coordinator.playing();
  }

  async function selectTrack(id) {
    activeId = id;
    const g = coordinator.requestPlay(id);
    htmlEngine.load({ songId: id, url: `http://127.0.0.1:9/media/${id}`, duration: 10 });
    await htmlEngine.play();
    assert.equal(coordinator.isCurrent(g, id), true);
    coordinator.playing();
  }

  let naturalEndedHandled = false;
  htmlEngine.on("ended", () => {
    if (!coordinator.ended(false)) return;
    naturalEndedHandled = true;
    if (repeatMode === "one") {
      void restartForRepeatOne();
    } else {
      const idx = trackOrder.indexOf(activeId);
      if (trackOrder[idx + 1]) void selectTrack(trackOrder[idx + 1]);
    }
  });

  await selectTrack("track-a");
  assert.equal(plays.length, 1);

  const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

  for (let cycle = 1; cycle <= 3; cycle++) {
    naturalEndedHandled = false;
    fakeEl.currentTime = 10;
    fakeEl.ended = true;
    fakeEl.paused = true;
    for (const fn of htmlListeners.get("ended") || []) fn();
    await flushAsync();
    assert.equal(naturalEndedHandled, true);
    assert.equal(activeId, "track-a", `cycle ${cycle} must stay on track-a`);
    assert.equal(fakeEl.paused, false, `cycle ${cycle} must keep playing`);
    assert.equal(coordinator.snapshot().phase, "playing");
    assert.equal(plays.length, 1 + cycle, `cycle ${cycle} must invoke play once`);
    assert.equal(plays.at(-1).startAt, 0, `cycle ${cycle} must restart from position 0`);
  }

  // Manual Next preserves Repeat One and switches to track-b, which also loops
  await selectTrack("track-b");
  assert.equal(repeatMode, "one");
  assert.equal(activeId, "track-b");
  fakeEl.currentTime = 10;
  fakeEl.ended = true;
  for (const fn of htmlListeners.get("ended") || []) fn();
  await flushAsync();
  assert.equal(activeId, "track-b");

  // Disabling Repeat One mid-song allows normal advance on ended
  repeatMode = "off";
  activeId = "track-a";
  await selectTrack("track-a");
  fakeEl.currentTime = 10;
  fakeEl.ended = true;
  for (const fn of htmlListeners.get("ended") || []) fn();
  await flushAsync();
  assert.equal(activeId, "track-b");
  htmlEngine.destroy();
});
