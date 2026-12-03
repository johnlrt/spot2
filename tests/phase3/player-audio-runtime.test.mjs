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

test("DualDeckPcmMixer performs 0-sample gapless handoff, equal-power crossfade, anti-click envelope, and resampling", () => {
  const source = read("src/features/player/engine/pcmRingBuffer.ts");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("module", "exports", js)(mod, mod.exports);
  const { PcmRingBuffer, DualDeckPcmMixer, ANTI_CLICK_FADE_FRAMES } = mod.exports;

  // Ring buffer wraparound verification
  const ring = new PcmRingBuffer(256);
  const chunk = new Float32Array(200 * 2);
  for (let i = 0; i < 200; i++) {
    chunk[i * 2] = i + 1;
    chunk[i * 2 + 1] = -(i + 1);
  }
  assert.equal(ring.pushInterleaved(chunk), 200);
  assert.equal(ring.consumeFrames(150), 150);
  assert.equal(ring.pushInterleaved(chunk), 200); // wraps across end -> 0
  assert.equal(ring.availableFrames, 250);
  assert.equal(ring.readSample(0, 0), 151);
  assert.equal(ring.readSample(50, 0), 1);

  // 0-sample gapless transition test
  const mixer = new DualDeckPcmMixer(48000, 4096);
  mixer.setVolume(1);
  mixer.setPlaybackRate(1);
  mixer.resetDeck("A", 1, 0, 100);
  mixer.resetDeck("B", 2, 0, 100);

  const deckASamples = new Float32Array(256 * 2);
  deckASamples.fill(0.5);
  const deckBSamples = new Float32Array(256 * 2);
  deckBSamples.fill(-0.8);

  mixer.pushDeckSamples("A", 1, deckASamples);
  mixer.markDeckEof("A", 1);
  mixer.pushDeckSamples("B", 2, deckBSamples);
  mixer.armGapless(2);
  mixer.setPlaying(true);

  const outL = new Float32Array(300);
  const outR = new Float32Array(300);
  const events = mixer.render(outL, outR);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { type: "gapless-advance", fromGeneration: 1, toGeneration: 2 });
  assert.equal(mixer.deckA.generation, 2);
  // Anti-click ramp settles by frame ANTI_CLICK_FADE_FRAMES; frame 255 is last of A, frame 256 is first of B with ZERO gap!
  assert.ok(outL[255] > 0.45, `last Deck A sample positive (${outL[255]})`);
  assert.ok(outL[256] < -0.75, `first Deck B sample immediately follows with 0 silent samples (${outL[256]})`);

  // Equal-power crossfade test (0.1s = 4800 frames at 48kHz)
  const cfMixer = new DualDeckPcmMixer(48000, 16384);
  cfMixer.setVolume(1);
  cfMixer.resetDeck("A", 10, 0, 8000);
  cfMixer.resetDeck("B", 11, 0, 8000);
  const cfA = new Float32Array(8000 * 2).fill(1.0);
  const cfB = new Float32Array(8000 * 2).fill(1.0);
  cfMixer.pushDeckSamples("A", 10, cfA);
  cfMixer.pushDeckSamples("B", 11, cfB);
  cfMixer.setPlaying(true);
  // Burn through anti-click ramp cleanly
  cfMixer.render(new Float32Array(ANTI_CLICK_FADE_FRAMES + 16), new Float32Array(ANTI_CLICK_FADE_FRAMES + 16));
  assert.equal(cfMixer.startCrossfade(0.1, 11), true);
  const cfL = new Float32Array(4800);
  const cfR = new Float32Array(4800);
  const cfEvents = cfMixer.render(cfL, cfR);
  assert.equal(cfEvents.some((e) => e.type === "crossfade-complete" && e.toGeneration === 11), true);
  // Midpoint cos(pi/4)+sin(pi/4) = sqrt(2) ~= 1.414 on correlated signals
  assert.ok(cfL[2400] > 1.3 && cfL[2400] < 1.45, `equal-power blend gain at midpoint (${cfL[2400]})`);
  assert.equal(cfMixer.deckA.generation, 11);

  // Daycore / Nightcore fractional resampling test
  const speedMixer = new DualDeckPcmMixer(48000, 4096);
  speedMixer.setVolume(1);
  speedMixer.resetDeck("A", 20, 0, 2000);
  const ramp = new Float32Array(1000 * 2);
  for (let i = 0; i < 1000; i++) {
    ramp[i * 2] = i / 1000;
    ramp[i * 2 + 1] = i / 1000;
  }
  speedMixer.pushDeckSamples("A", 20, ramp);
  speedMixer.setPlaybackRate(0.85);
  speedMixer.setPlaying(true);
  speedMixer.render(new Float32Array(200), new Float32Array(200));
  const consumedDaycore = speedMixer.deckA.ring.consumedFrames;
  assert.ok(consumedDaycore >= 165 && consumedDaycore <= 175, `0.85x speed consumed ~170 frames (${consumedDaycore})`);

  // Anti-click pause envelope decays smoothly instead of hard step to 0
  speedMixer.setPlaying(false);
  const tailL = new Float32Array(ANTI_CLICK_FADE_FRAMES);
  const tailR = new Float32Array(ANTI_CLICK_FADE_FRAMES);
  speedMixer.render(tailL, tailR);
  assert.ok(tailL[0] > 0.05 && tailL[ANTI_CLICK_FADE_FRAMES - 1] === 0);
});

test("public pcm-worklet-processor.js is valid CSP-clean worklet script", () => {
  const worklet = read("public/pcm-worklet-processor.js");
  assert.doesNotMatch(worklet, /^\s*(import|export)\b/m);
  assert.match(worklet, /registerProcessor\("localtify-pcm-engine",\s*LocaltifyPcmProcessor\)/);
  const registered = [];
  new Function("AudioWorkletProcessor", "registerProcessor", worklet)(
    class AudioWorkletProcessor { constructor() { this.port = { postMessage() {} }; } },
    (name, cls) => registered.push([name, typeof cls])
  );
  assert.deepEqual(registered, [["localtify-pcm-engine", "function"]]);
});
