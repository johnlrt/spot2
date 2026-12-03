import {
  getAudioEffectProfile,
  type AudioEffectProfileInput
} from "../audio/audioEffectRuntime";
import { clampFinite as clamp } from "../../../shared/utils/format";

export type PcmTrackDescriptor = {
  songId: string;
  filePath: string;
  duration?: number;
};

export type PcmEngineTransitionDetail = {
  fromSongId: string;
  toSongId: string;
  toFilePath: string;
};

export type PcmPlaybackEngineCallbacks = {
  onCanPlay?: () => void;
  onPlaying?: () => void;
  onPlay?: () => void;
  onPause?: () => void;
  onTimeUpdate?: (time: number) => void;
  onEnded?: () => void;
  onLoadedMetadata?: (duration: number) => void;
  onDurationChange?: (duration: number) => void;
  onSeeking?: () => void;
  onSeeked?: () => void;
  onError?: (error: { code: number; message: string }) => void;
  onGaplessAdvance?: (detail: PcmEngineTransitionDetail) => void;
  onCrossfadeComplete?: (detail: PcmEngineTransitionDetail) => void;
  onFallbackToHtmlAudio?: (reason: string) => void;
};

type DeckSlot = "A" | "B";

type DeckSession = {
  generation: number;
  songId: string;
  filePath: string;
  duration: number;
  abortController: AbortController | null;
  freeFrames: number;
  availableFrames: number;
  waiters: Set<() => void>;
};

const PCM_SAMPLE_RATE = 48000;
const RING_CAPACITY_FRAMES = PCM_SAMPLE_RATE * 4;
const STREAM_CHUNK_FRAMES = 4096;

function createEmptyDeckSession(): DeckSession {
  return {
    generation: 0,
    songId: "",
    filePath: "",
    duration: 0,
    abortController: null,
    freeFrames: RING_CAPACITY_FRAMES,
    availableFrames: 0,
    waiters: new Set()
  };
}

export class PcmPlaybackEngine {
  private callbacks: PcmPlaybackEngineCallbacks;
  private context: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserData: Uint8Array<ArrayBuffer> | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private delay: DelayNode | null = null;
  private feedback: GainNode | null = null;
  private filter: BiquadFilterNode | null = null;
  private wetConnected = false;
  private initPromise: Promise<boolean> | null = null;
  private destroyed = false;
  private degraded = false;

  private generationCounter = 0;
  private deckA: DeckSession = createEmptyDeckSession();
  private deckB: DeckSession = createEmptyDeckSession();

  private srcValue = "";
  private currentTimeValue = 0;
  private durationValue = 0;
  private volumeValue = 1;
  private mutedValue = false;
  private playbackRateValue = 1;
  private preservesPitchValue = true;
  private pausedValue = true;
  private endedValue = false;
  private readyStateValue = 0;
  private errorValue: { code: number; message: string } | null = null;
  private preloadValue = "auto";

  private trackUrlRegistry = new Map<string, PcmTrackDescriptor>();
  private currentTrackHint: PcmTrackDescriptor | null = null;
  private crossfadeInFlight = false;
  private pendingEffectInput: AudioEffectProfileInput | null = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  private mediaFacade: HTMLAudioElement;

  constructor(callbacks: PcmPlaybackEngineCallbacks = {}) {
    this.callbacks = callbacks;
    this.mediaFacade = this.buildMediaElementFacade();
  }

  updateCallbacks(callbacks: PcmPlaybackEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  asMediaElement(): HTMLAudioElement {
    return this.mediaFacade;
  }

  registerTrackUrl(url: string, descriptor: PcmTrackDescriptor): void {
    if (!url || !descriptor?.filePath) return;
    this.trackUrlRegistry.delete(url);
    this.trackUrlRegistry.set(url, {
      songId: descriptor.songId,
      filePath: descriptor.filePath,
      duration: descriptor.duration
    });
    while (this.trackUrlRegistry.size > 128) {
      const oldest = this.trackUrlRegistry.keys().next().value;
      if (!oldest) break;
      this.trackUrlRegistry.delete(oldest);
    }
  }

  setCurrentTrackHint(descriptor: PcmTrackDescriptor | null): void {
    this.currentTrackHint = descriptor && descriptor.filePath ? { ...descriptor } : null;
  }

  getActiveSongId(): string {
    return this.deckA.songId;
  }

  getActiveFilePath(): string {
    return this.deckA.filePath;
  }

  isCrossfading(): boolean {
    return this.crossfadeInFlight;
  }

  getAnalyser(): { analyser: AnalyserNode; data: Uint8Array<ArrayBuffer> } | null {
    if (this.degraded || !this.context || this.context.state !== "running" || !this.analyser || !this.analyserData) {
      return null;
    }
    return { analyser: this.analyser, data: this.analyserData };
  }

  private emitEvent(type: string): void {
    const bucket = this.listeners.get(type);
    if (bucket?.size) {
      const event = { type, target: this.mediaFacade, currentTarget: this.mediaFacade };
      for (const listener of [...bucket]) {
        try { listener(event); } catch {}
      }
    }
    switch (type) {
      case "canplay": this.callbacks.onCanPlay?.(); break;
      case "playing": this.callbacks.onPlaying?.(); break;
      case "play": this.callbacks.onPlay?.(); break;
      case "pause": this.callbacks.onPause?.(); break;
      case "timeupdate": this.callbacks.onTimeUpdate?.(this.currentTimeValue); break;
      case "ended": this.callbacks.onEnded?.(); break;
      case "loadedmetadata": this.callbacks.onLoadedMetadata?.(this.durationValue); break;
      case "durationchange": this.callbacks.onDurationChange?.(this.durationValue); break;
      case "seeking": this.callbacks.onSeeking?.(); break;
      case "seeked": this.callbacks.onSeeked?.(); break;
      case "error":
        if (this.errorValue) this.callbacks.onError?.(this.errorValue);
        break;
      default: break;
    }
  }

  private triggerFallback(reason: string): void {
    if (this.degraded || this.destroyed) return;
    this.degraded = true;
    this.abortDeck("A");
    this.abortDeck("B");
    this.pausedValue = true;
    this.callbacks.onFallbackToHtmlAudio?.(reason);
  }

  async ensureInitialized(): Promise<boolean> {
    if (this.destroyed || this.degraded) return false;
    if (this.workletNode && this.context) {
      if (this.context.state === "suspended") {
        await this.context.resume().catch(() => undefined);
      }
      return true;
    }
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const status = await window.localitfy?.playbackEngineStatus?.();
        if (!status?.ok || !status.available) {
          this.triggerFallback(status?.reason || "PCM backend unavailable");
          return false;
        }
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx || typeof AudioWorkletNode !== "function") {
          this.triggerFallback("AudioWorklet not supported");
          return false;
        }
        const ctx = new Ctx({ sampleRate: PCM_SAMPLE_RATE, latencyHint: "playback" });
        const moduleUrl = new URL("./pcm-worklet-processor.js", window.location.href).href;
        await ctx.audioWorklet.addModule(moduleUrl);
        if (this.destroyed) {
          await ctx.close().catch(() => undefined);
          return false;
        }

        const workletNode = new AudioWorkletNode(ctx, "localtify-pcm-engine", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2]
        });

        const dryGain = ctx.createGain();
        const wetGain = ctx.createGain();
        const delay = ctx.createDelay(1.0);
        const feedback = ctx.createGain();
        const filter = ctx.createBiquadFilter();
        filter.type = "lowpass";
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        const analyserData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));

        dryGain.gain.value = 1;
        wetGain.gain.value = 0;
        delay.delayTime.value = 0.14;
        feedback.gain.value = 0;
        filter.frequency.value = 3400;

        workletNode.connect(dryGain);
        dryGain.connect(analyser);
        analyser.connect(ctx.destination);

        workletNode.port.onmessage = (event) => this.handleWorkletMessage(event.data);

        this.context = ctx;
        this.workletNode = workletNode;
        this.dryGain = dryGain;
        this.wetGain = wetGain;
        this.delay = delay;
        this.feedback = feedback;
        this.filter = filter;
        this.analyser = analyser;
        this.analyserData = analyserData;

        workletNode.port.postMessage({
          type: "set-volume",
          volume: this.mutedValue ? 0 : this.volumeValue
        });
        if (this.pendingEffectInput) {
          this.applyEffects(this.pendingEffectInput);
        } else {
          workletNode.port.postMessage({ type: "set-rate", rate: this.playbackRateValue });
        }
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => undefined);
        }
        return true;
      } catch (error) {
        this.triggerFallback(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  private notifyDeckWaiters(deck: DeckSession): void {
    if (!deck.waiters.size) return;
    for (const wake of [...deck.waiters]) {
      deck.waiters.delete(wake);
      wake();
    }
  }

  private waitForRingSpace(deckSlot: DeckSlot, generation: number, minFrames: number, signal: AbortSignal): Promise<boolean> {
    const deck = deckSlot === "A" ? this.deckA : this.deckB;
    if (signal.aborted || deck.generation !== generation) return Promise.resolve(false);
    if (deck.freeFrames >= minFrames) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      let timer: number | null = null;
      const check = () => {
        if (signal.aborted || this.destroyed || deck.generation !== generation) {
          finish(false);
          return;
        }
        if (deck.freeFrames >= minFrames) {
          finish(true);
        }
      };
      const finish = (result: boolean) => {
        if (timer !== null) window.clearTimeout(timer);
        deck.waiters.delete(check);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => finish(false);
      deck.waiters.add(check);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = window.setTimeout(() => {
        if (signal.aborted || this.destroyed || deck.generation !== generation) {
          finish(false);
          return;
        }
        // Poll wake fallback in case AudioContext was suspended temporarily
        deck.waiters.delete(check);
        resolve(true);
      }, 250);
    });
  }

  private handleWorkletMessage(msg: Record<string, unknown> | null | undefined): void {
    if (!msg || typeof msg !== "object" || this.destroyed) return;
    switch (msg.type) {
      case "chunk-ack":
      case "need-data": {
        const deck = msg.deck === "B" ? this.deckB : this.deckA;
        if (deck.generation === Number(msg.generation)) {
          deck.freeFrames = Math.max(0, Number(msg.freeFrames) || 0);
          deck.availableFrames = Math.max(0, Number(msg.availableFrames) || 0);
          this.notifyDeckWaiters(deck);
        }
        break;
      }
      case "progress": {
        if (this.deckA.generation !== Number(msg.generation)) return;
        const nextTime = Math.max(0, Number(msg.currentTime) || 0);
        this.currentTimeValue = nextTime;
        this.emitEvent("timeupdate");
        break;
      }
      case "gapless-advance":
      case "crossfade-complete": {
        const fromSongId = this.deckA.songId;
        const toSongId = this.deckB.songId;
        const toFilePath = this.deckB.filePath;
        const nextGen = Number(msg.toGeneration) || this.deckB.generation;

        this.deckA.abortController?.abort();
        this.notifyDeckWaiters(this.deckA);

        this.deckA = {
          ...this.deckB,
          generation: nextGen
        };
        this.deckB = createEmptyDeckSession();
        this.crossfadeInFlight = false;
        this.currentTimeValue = 0;
        this.durationValue = this.deckA.duration;
        this.endedValue = false;
        this.readyStateValue = 4;
        this.currentTrackHint = toFilePath ? { songId: toSongId, filePath: toFilePath, duration: this.durationValue } : null;

        this.emitEvent("loadedmetadata");
        this.emitEvent("durationchange");
        if (msg.type === "crossfade-complete") {
          this.callbacks.onCrossfadeComplete?.({ fromSongId, toSongId, toFilePath });
        } else {
          this.callbacks.onGaplessAdvance?.({ fromSongId, toSongId, toFilePath });
        }
        break;
      }
      case "ended": {
        if (this.deckA.generation !== Number(msg.generation)) return;
        this.pausedValue = true;
        this.endedValue = true;
        this.crossfadeInFlight = false;
        if (this.durationValue > 0) this.currentTimeValue = this.durationValue;
        this.emitEvent("timeupdate");
        this.emitEvent("ended");
        break;
      }
      default: break;
    }
  }

  private abortDeck(slot: DeckSlot): void {
    const deck = slot === "A" ? this.deckA : this.deckB;
    deck.abortController?.abort();
    deck.abortController = null;
    this.notifyDeckWaiters(deck);
    if (slot === "B" && this.workletNode) {
      this.workletNode.port.postMessage({ type: "clear-b" });
      this.crossfadeInFlight = false;
    }
  }

  private async streamIntoDeck(slot: DeckSlot, generation: number, pcmUrl: string, signal: AbortSignal): Promise<void> {
    const deck = () => (slot === "A" ? this.deckA : this.deckB);
    let response: Response;
    try {
      response = await fetch(pcmUrl, { signal, cache: "no-store" });
    } catch (error) {
      if (signal.aborted || this.destroyed) return;
      if (slot === "A" && deck().generation === generation) {
        this.handleStreamFailure(error instanceof Error ? error.message : "PCM fetch failed");
      }
      return;
    }

    if (signal.aborted || this.destroyed || deck().generation !== generation) return;
    if (!response.ok || !response.body) {
      if (slot === "A") {
        this.handleStreamFailure(`PCM stream error (${response.status})`);
      }
      return;
    }

    const reader = response.body.getReader();
    let remainder: Uint8Array = new Uint8Array(0);
    let firstChunkSent = false;

    try {
      while (!signal.aborted && !this.destroyed && deck().generation === generation) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let combined: Uint8Array;
        if (remainder.byteLength > 0) {
          combined = new Uint8Array(remainder.byteLength + value.byteLength);
          combined.set(remainder, 0);
          combined.set(value, remainder.byteLength);
        } else {
          combined = value;
        }

        const alignedByteLength = combined.byteLength - (combined.byteLength % 8);
        remainder = combined.subarray(alignedByteLength);
        if (alignedByteLength === 0) continue;

        const totalFrames = alignedByteLength / 8;
        let frameOffset = 0;
        while (frameOffset < totalFrames && !signal.aborted && !this.destroyed && deck().generation === generation) {
          const sliceFrames = Math.min(STREAM_CHUNK_FRAMES, totalFrames - frameOffset);
          const ready = await this.waitForRingSpace(slot, generation, Math.min(sliceFrames, 1024), signal);
          if (!ready || signal.aborted || this.destroyed || deck().generation !== generation || !this.workletNode) break;

          const startByte = frameOffset * 8;
          const endByte = startByte + sliceFrames * 8;
          const copy = combined.slice(startByte, endByte);
          const samples = new Float32Array(copy.buffer);
          deck().freeFrames = Math.max(0, deck().freeFrames - sliceFrames);
          this.workletNode.port.postMessage(
            { type: "chunk", deck: slot, generation, samples },
            [samples.buffer]
          );
          frameOffset += sliceFrames;

          if (!firstChunkSent) {
            firstChunkSent = true;
            if (slot === "A" && deck().generation === generation) {
              this.readyStateValue = 4;
              this.emitEvent("canplay");
              if (!this.pausedValue) this.emitEvent("playing");
            }
          }
        }
      }

      if (!signal.aborted && !this.destroyed && deck().generation === generation && this.workletNode) {
        this.workletNode.port.postMessage({ type: "eof", deck: slot, generation });
        if (!firstChunkSent && slot === "A") {
          this.readyStateValue = 4;
          this.emitEvent("canplay");
        }
      }
    } catch (error) {
      if (signal.aborted || this.destroyed) return;
      if (slot === "A" && deck().generation === generation) {
        this.handleStreamFailure(error instanceof Error ? error.message : "PCM stream aborted");
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
  }

  private handleStreamFailure(message: string): void {
    this.errorValue = { code: 3, message };
    this.pausedValue = true;
    this.emitEvent("error");
  }

  async openDeckA(descriptor: PcmTrackDescriptor, startSeconds = 0, autoPlay = !this.pausedValue): Promise<boolean> {
    if (this.destroyed || this.degraded || !descriptor?.filePath) return false;
    const ready = await this.ensureInitialized();
    if (!ready || !this.workletNode) return false;

    const safeStart = Math.max(0, Number.isFinite(startSeconds) ? startSeconds : 0);
    const generation = ++this.generationCounter;

    this.abortDeck("A");
    const controller = new AbortController();
    this.deckA = {
      generation,
      songId: descriptor.songId,
      filePath: descriptor.filePath,
      duration: Math.max(0, Number(descriptor.duration) || 0),
      abortController: controller,
      freeFrames: RING_CAPACITY_FRAMES,
      availableFrames: 0,
      waiters: new Set()
    };
    this.currentTimeValue = safeStart;
    this.endedValue = false;
    this.errorValue = null;
    this.readyStateValue = 1;
    this.emitEvent("loadstart");

    const opened = await window.localitfy?.playbackEngineOpen?.({
      filePath: descriptor.filePath,
      startSeconds: safeStart
    });

    if (controller.signal.aborted || this.destroyed || this.deckA.generation !== generation) {
      return false;
    }

    if (!opened?.ok || !opened.pcmUrl) {
      this.errorValue = { code: opened?.fileExists === false ? 2 : 4, message: opened?.error || "PCM engine failed to open track" };
      this.pausedValue = true;
      this.emitEvent("error");
      return false;
    }

    const duration = Number.isFinite(opened.duration) && (opened.duration || 0) > 0
      ? Number(opened.duration)
      : Math.max(0, Number(descriptor.duration) || 0);
    this.deckA.duration = duration;
    this.durationValue = duration;
    this.readyStateValue = 2;
    this.emitEvent("loadedmetadata");
    this.emitEvent("durationchange");

    this.workletNode.port.postMessage({
      type: "reset",
      deck: "A",
      generation,
      startSeconds: safeStart,
      durationSeconds: duration,
      autoPlay
    });

    void this.streamIntoDeck("A", generation, opened.pcmUrl, controller.signal);
    return true;
  }

  async preloadNext(descriptor: PcmTrackDescriptor): Promise<number> {
    if (this.destroyed || this.degraded || !descriptor?.filePath) return 0;
    if (this.deckB.generation > 0 && this.deckB.songId === descriptor.songId && this.deckB.filePath === descriptor.filePath) {
      return this.deckB.generation;
    }
    const ready = await this.ensureInitialized();
    if (!ready || !this.workletNode) return 0;

    const generation = ++this.generationCounter;
    this.abortDeck("B");
    const controller = new AbortController();
    this.deckB = {
      generation,
      songId: descriptor.songId,
      filePath: descriptor.filePath,
      duration: Math.max(0, Number(descriptor.duration) || 0),
      abortController: controller,
      freeFrames: RING_CAPACITY_FRAMES,
      availableFrames: 0,
      waiters: new Set()
    };

    const opened = await window.localitfy?.playbackEngineOpen?.({
      filePath: descriptor.filePath,
      startSeconds: 0
    });
    if (controller.signal.aborted || this.destroyed || this.deckB.generation !== generation) return 0;
    if (!opened?.ok || !opened.pcmUrl) {
      this.deckB = createEmptyDeckSession();
      return 0;
    }

    const duration = Number.isFinite(opened.duration) && (opened.duration || 0) > 0
      ? Number(opened.duration)
      : Math.max(0, Number(descriptor.duration) || 0);
    this.deckB.duration = duration;
    this.workletNode.port.postMessage({
      type: "reset",
      deck: "B",
      generation,
      startSeconds: 0,
      durationSeconds: duration
    });
    void this.streamIntoDeck("B", generation, opened.pcmUrl, controller.signal);
    return generation;
  }

  async armGapless(descriptor: PcmTrackDescriptor): Promise<boolean> {
    if (this.destroyed || this.degraded || this.crossfadeInFlight) return false;
    const genB = await this.preloadNext(descriptor);
    if (!genB || !this.workletNode || this.deckB.generation !== genB) return false;
    this.workletNode.port.postMessage({ type: "arm-gapless", generation: genB, armed: true });
    return true;
  }

  clearNext(): void {
    this.abortDeck("B");
    this.deckB = createEmptyDeckSession();
  }

  async startCrossfade(descriptor: PcmTrackDescriptor, durationSeconds: number): Promise<boolean> {
    if (this.destroyed || this.degraded || this.crossfadeInFlight || this.pausedValue) return false;
    const ownerGenA = this.deckA.generation;
    const genB = await this.preloadNext(descriptor);
    if (!genB || !this.workletNode || this.deckA.generation !== ownerGenA || this.deckB.generation !== genB || this.pausedValue) {
      return false;
    }
    this.crossfadeInFlight = true;
    this.workletNode.port.postMessage({
      type: "start-crossfade",
      generation: genB,
      durationSeconds: clamp(durationSeconds, 0.5, 12)
    });
    return true;
  }

  applyEffects(input: AudioEffectProfileInput): void {
    this.pendingEffectInput = { ...input };
    const profile = getAudioEffectProfile(input);
    this.playbackRateValue = profile.playbackRate;
    this.preservesPitchValue = profile.preservesPitch;

    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: "set-rate", rate: profile.playbackRate });
    }

    if (!this.context || !this.dryGain || !this.wetGain || !this.delay || !this.feedback || !this.filter || !this.workletNode || !this.analyser) {
      return;
    }

    const at = this.context.currentTime;
    const wantWet = profile.wetGain > 0.001;
    if (wantWet && !this.wetConnected) {
      this.workletNode.connect(this.delay);
      this.delay.connect(this.filter);
      this.filter.connect(this.wetGain);
      this.wetGain.connect(this.analyser);
      this.filter.connect(this.feedback);
      this.feedback.connect(this.delay);
      this.wetConnected = true;
    } else if (!wantWet && this.wetConnected) {
      try {
        this.workletNode.disconnect(this.delay);
        this.delay.disconnect(this.filter);
        this.filter.disconnect(this.wetGain);
        this.wetGain.disconnect(this.analyser);
        this.filter.disconnect(this.feedback);
        this.feedback.disconnect(this.delay);
      } catch {}
      this.wetConnected = false;
    }

    this.dryGain.gain.setTargetAtTime(profile.dryGain, at, 0.04);
    this.wetGain.gain.setTargetAtTime(profile.wetGain, at, 0.04);
    this.delay.delayTime.setTargetAtTime(profile.delaySeconds, at, 0.06);
    this.feedback.gain.setTargetAtTime(profile.feedbackGain, at, 0.06);
    this.filter.frequency.setTargetAtTime(profile.lowpassHz, at, 0.06);
  }

  async resumeContext(): Promise<void> {
    if (this.context && this.context.state === "suspended") {
      await this.context.resume().catch(() => undefined);
    }
  }

  async play(): Promise<void> {
    if (this.degraded || this.destroyed) return;
    const ready = await this.ensureInitialized();
    if (!ready || !this.workletNode) return;
    if (this.context?.state === "suspended") {
      await this.context.resume().catch(() => undefined);
    }
    if (this.endedValue && this.deckA.filePath) {
      this.pausedValue = false;
      this.endedValue = false;
      await this.openDeckA({ songId: this.deckA.songId, filePath: this.deckA.filePath, duration: this.deckA.duration }, 0, true);
      this.emitEvent("play");
      this.emitEvent("playing");
      return;
    }
    this.pausedValue = false;
    this.workletNode.port.postMessage({ type: "play" });
    this.emitEvent("play");
    if (this.readyStateValue >= 2) this.emitEvent("playing");
  }

  pause(): void {
    if (this.pausedValue) return;
    this.pausedValue = true;
    this.workletNode?.port.postMessage({ type: "pause" });
    this.emitEvent("pause");
  }

  seek(seconds: number): void {
    const duration = this.durationValue > 0 ? this.durationValue : Number.POSITIVE_INFINITY;
    const target = clamp(Number(seconds) || 0, 0, duration);
    this.currentTimeValue = target;
    this.emitEvent("seeking");
    this.emitEvent("timeupdate");

    if (this.deckA.filePath) {
      void this.openDeckA(
        { songId: this.deckA.songId, filePath: this.deckA.filePath, duration: this.deckA.duration },
        target,
        !this.pausedValue
      ).then((ok) => {
        if (ok) this.emitEvent("seeked");
      });
    } else {
      this.emitEvent("seeked");
    }
  }

  private resolveDescriptorForUrl(url: string): PcmTrackDescriptor | null {
    const registered = this.trackUrlRegistry.get(url);
    if (registered) return registered;
    if (this.currentTrackHint?.filePath) return this.currentTrackHint;
    return null;
  }

  private buildMediaElementFacade(): HTMLAudioElement {
    const engine = this;
    const facade = {
      get src() {
        return engine.srcValue;
      },
      set src(nextUrl: string) {
        const normalized = String(nextUrl || "");
        if (normalized === engine.srcValue) return;
        engine.srcValue = normalized;
        if (!normalized) {
          engine.abortDeck("A");
          engine.deckA = createEmptyDeckSession();
          engine.durationValue = 0;
          engine.currentTimeValue = 0;
          engine.readyStateValue = 0;
          return;
        }
        const descriptor = engine.resolveDescriptorForUrl(normalized);
        if (!descriptor) return;
        if (engine.deckA.songId === descriptor.songId && engine.deckA.filePath === descriptor.filePath && engine.deckA.generation > 0) {
          return;
        }
        if (engine.deckB.generation > 0 && engine.deckB.songId === descriptor.songId && engine.deckB.filePath === descriptor.filePath && engine.workletNode) {
          engine.deckA.abortController?.abort();
          engine.notifyDeckWaiters(engine.deckA);
          engine.deckA = { ...engine.deckB };
          engine.deckB = createEmptyDeckSession();
          engine.crossfadeInFlight = false;
          engine.currentTimeValue = 0;
          engine.durationValue = engine.deckA.duration;
          engine.endedValue = false;
          engine.readyStateValue = 4;
          engine.workletNode.port.postMessage({ type: "promote-b", silent: true });
          engine.emitEvent("loadedmetadata");
          engine.emitEvent("durationchange");
          engine.emitEvent("canplay");
          return;
        }
        void engine.openDeckA(descriptor, 0, !engine.pausedValue);
      },
      get currentTime() {
        return engine.currentTimeValue;
      },
      set currentTime(seconds: number) {
        engine.seek(seconds);
      },
      get duration() {
        return engine.durationValue;
      },
      get volume() {
        return engine.volumeValue;
      },
      set volume(val: number) {
        const safe = clamp(Number(val) || 0, 0, 1);
        engine.volumeValue = safe;
        engine.workletNode?.port.postMessage({
          type: "set-volume",
          volume: engine.mutedValue ? 0 : safe
        });
        engine.emitEvent("volumechange");
      },
      get muted() {
        return engine.mutedValue;
      },
      set muted(val: boolean) {
        engine.mutedValue = Boolean(val);
        engine.workletNode?.port.postMessage({
          type: "set-volume",
          volume: engine.mutedValue ? 0 : engine.volumeValue
        });
        engine.emitEvent("volumechange");
      },
      get playbackRate() {
        return engine.playbackRateValue;
      },
      set playbackRate(val: number) {
        const safe = clamp(Number(val) || 1, 0.25, 4);
        engine.playbackRateValue = safe;
        engine.workletNode?.port.postMessage({ type: "set-rate", rate: safe });
        engine.emitEvent("ratechange");
      },
      get preservesPitch() {
        return engine.preservesPitchValue;
      },
      set preservesPitch(val: boolean) {
        engine.preservesPitchValue = Boolean(val);
      },
      get paused() {
        return engine.pausedValue;
      },
      get ended() {
        return engine.endedValue;
      },
      get readyState() {
        return engine.readyStateValue;
      },
      get error() {
        return engine.errorValue;
      },
      get preload() {
        return engine.preloadValue;
      },
      set preload(val: string) {
        engine.preloadValue = String(val || "auto");
      },
      play: () => engine.play(),
      pause: () => engine.pause(),
      load: () => {
        if (!engine.srcValue) return;
        const descriptor = engine.resolveDescriptorForUrl(engine.srcValue);
        if (!descriptor) return;
        if (engine.deckA.songId === descriptor.songId && engine.deckA.filePath === descriptor.filePath && engine.deckA.generation > 0) {
          return;
        }
        void engine.openDeckA(descriptor, 0, !engine.pausedValue);
      },
      removeAttribute: (name: string) => {
        if (name === "src") {
          engine.srcValue = "";
          engine.abortDeck("A");
          engine.deckA = createEmptyDeckSession();
          engine.durationValue = 0;
          engine.currentTimeValue = 0;
          engine.readyStateValue = 0;
        }
      },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        const bucket = engine.listeners.get(type) ?? new Set();
        bucket.add(listener);
        engine.listeners.set(type, bucket);
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        engine.listeners.get(type)?.delete(listener);
      }
    };
    return facade as unknown as HTMLAudioElement;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortDeck("A");
    this.abortDeck("B");
    this.deckA = createEmptyDeckSession();
    this.deckB = createEmptyDeckSession();
    this.listeners.clear();
    try { this.workletNode?.port.close(); } catch {}
    try { this.workletNode?.disconnect(); } catch {}
    try { this.dryGain?.disconnect(); } catch {}
    try { this.wetGain?.disconnect(); } catch {}
    try { this.delay?.disconnect(); } catch {}
    try { this.feedback?.disconnect(); } catch {}
    try { this.filter?.disconnect(); } catch {}
    try { this.analyser?.disconnect(); } catch {}
    if (this.context && this.context.state !== "closed") {
      void this.context.close().catch(() => undefined);
    }
    this.context = null;
    this.workletNode = null;
    void window.localitfy?.playbackEngineStop?.().catch(() => undefined);
  }
}
