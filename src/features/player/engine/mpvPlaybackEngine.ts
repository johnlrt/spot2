import {
  getAudioEffectProfile,
  type AudioEffectProfileInput
} from "../audio/audioEffectRuntime";
import { clampFinite as clamp } from "../../../shared/utils/format";

export type MpvTrackDescriptor = {
  songId: string;
  filePath: string;
  duration?: number;
};

export type MpvTransitionDetail = {
  fromSongId: string;
  toSongId: string;
  toFilePath: string;
};

export type MpvBridge = {
  mpvStatus?: () => Promise<LocalitfyMpvStatus>;
  mpvCommand?: (payload: LocalitfyMpvCommandPayload) => Promise<LocalitfyMpvCommandResult>;
  onMpvEvent?: (callback: (event: LocalitfyMpvEvent) => void) => () => void;
};

export type MpvPlaybackEngineCallbacks = {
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
  onGaplessAdvance?: (detail: MpvTransitionDetail) => void;
  onFallbackToHtmlAudio?: (reason: string) => void;
};

export class MpvPlaybackEngine {
  private callbacks: MpvPlaybackEngineCallbacks;
  private bridge: MpvBridge | null;
  private unsubscribeEvents: (() => void) | null = null;
  private destroyed = false;
  private degraded = false;
  private fallbackSent = false;

  private activeTrack: MpvTrackDescriptor | null = null;
  private activeGeneration = 0;
  private preloadedTrack: MpvTrackDescriptor | null = null;
  private loadSequence = 0;
  private pendingLoadPromise: Promise<void> | null = null;
  private statusChecked = false;
  private statusPromise: Promise<boolean> | null = null;

  private srcValue = "";
  private currentTimeValue = 0;
  private durationValue = 0;
  private volumeValue = 1;
  private mutedValue = false;
  private playbackRateValue = 1;
  private preservesPitchValue = true;
  private loopFileValue = false;
  private pausedValue = true;
  private endedValue = false;
  private readyStateValue = 0;
  private errorValue: { code: number; message: string } | null = null;
  private preloadValue = "auto";

  private trackUrlRegistry = new Map<string, MpvTrackDescriptor>();
  private currentTrackHint: MpvTrackDescriptor | null = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  private mediaFacade: HTMLAudioElement;

  constructor(callbacks: MpvPlaybackEngineCallbacks = {}, bridge?: MpvBridge) {
    this.callbacks = callbacks;
    this.bridge = bridge ?? (typeof window !== "undefined" ? (window.localitfy as MpvBridge) : null);
    this.mediaFacade = this.buildMediaElementFacade();
    if (this.bridge?.onMpvEvent) {
      this.unsubscribeEvents = this.bridge.onMpvEvent((event) => this.handleMpvEvent(event));
    }
  }

  updateCallbacks(callbacks: MpvPlaybackEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  getActiveSongId(): string {
    return this.activeTrack?.songId || "";
  }

  asMediaElement(): HTMLAudioElement {
    return this.mediaFacade;
  }

  registerTrackUrl(url: string, descriptor: MpvTrackDescriptor): void {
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

  setCurrentTrackHint(descriptor: MpvTrackDescriptor | null): void {
    this.currentTrackHint = descriptor && descriptor.filePath ? { ...descriptor } : null;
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
    if (this.destroyed || this.fallbackSent) return;
    this.fallbackSent = true;
    this.degraded = true;
    this.pausedValue = true;
    this.activeGeneration = 0;
    this.preloadedTrack = null;
    void this.bridge?.mpvCommand?.({ action: "stop" }).catch(() => undefined);
    this.callbacks.onFallbackToHtmlAudio?.(reason);
  }

  async ensureAvailable(): Promise<boolean> {
    if (this.destroyed || this.degraded) return false;
    if (!this.bridge?.mpvStatus || !this.bridge?.mpvCommand) {
      this.triggerFallback("mpv bridge unavailable");
      return false;
    }
    if (this.statusChecked) return true;
    if (this.statusPromise) return this.statusPromise;

    this.statusPromise = this.bridge
      .mpvStatus()
      .then((status) => {
        if (!status?.ok || !status.available) {
          this.triggerFallback(status?.reason || "mpv binary unavailable");
          return false;
        }
        this.statusChecked = true;
        return true;
      })
      .catch((error) => {
        this.triggerFallback(error instanceof Error ? error.message : String(error));
        return false;
      })
      .finally(() => {
        this.statusPromise = null;
      });

    return this.statusPromise;
  }

  private isCurrentEvent(event: LocalitfyMpvEvent): boolean {
    if (this.destroyed || this.degraded || !this.activeTrack) return false;
    if (typeof event.generation === "number" && event.generation !== this.activeGeneration) {
      return false;
    }
    if (event.trackId && event.trackId !== this.activeTrack.songId) {
      return false;
    }
    return true;
  }

  private handleMpvEvent(event: LocalitfyMpvEvent): void {
    if (!event || typeof event !== "object" || this.destroyed || this.degraded) return;

    if (event.type === "crashed") {
      this.triggerFallback(event.reason || "mpv process terminated unexpectedly");
      return;
    }

    if (event.type === "gapless-advance") {
      const next = this.preloadedTrack;
      const toTrackId = String(event.toTrackId || event.trackId || "");
      const nextGen = Number(event.generation || 0);
      if (!next || !toTrackId || next.songId !== toTrackId || nextGen <= this.activeGeneration) {
        return;
      }
      const fromSongId = this.activeTrack?.songId || String(event.fromTrackId || "");
      this.activeTrack = { ...next };
      this.activeGeneration = nextGen;
      this.preloadedTrack = null;
      this.currentTimeValue = 0;
      this.durationValue = Math.max(0, Number(next.duration) || 0);
      this.endedValue = false;
      this.readyStateValue = 4;
      this.currentTrackHint = { ...next };

      this.emitEvent("loadedmetadata");
      this.emitEvent("durationchange");
      this.callbacks.onGaplessAdvance?.({
        fromSongId,
        toSongId: next.songId,
        toFilePath: next.filePath
      });
      return;
    }

    if (!this.isCurrentEvent(event)) return;

    switch (event.type) {
      case "loaded": {
        this.readyStateValue = 4;
        if (typeof event.duration === "number" && event.duration > 0) {
          this.durationValue = event.duration;
          this.emitEvent("loadedmetadata");
          this.emitEvent("durationchange");
        }
        this.emitEvent("canplay");
        if (!this.pausedValue) this.emitEvent("playing");
        break;
      }
      case "duration": {
        const nextDur = Number(event.value);
        if (Number.isFinite(nextDur) && nextDur > 0) {
          this.durationValue = nextDur;
          this.emitEvent("loadedmetadata");
          this.emitEvent("durationchange");
        }
        break;
      }
      case "time-pos": {
        const pos = Number(event.value);
        if (Number.isFinite(pos) && pos >= 0) {
          this.currentTimeValue = pos;
          this.emitEvent("timeupdate");
        }
        break;
      }
      case "pause": {
        const paused = Boolean(event.value);
        if (this.pendingLoadPromise || paused !== this.pausedValue) break;
        break;
      }
      case "seeked": {
        if (typeof event.value === "number" && Number.isFinite(event.value)) {
          this.currentTimeValue = Math.max(0, event.value);
        }
        this.emitEvent("timeupdate");
        this.emitEvent("seeked");
        break;
      }
      case "ended": {
        if (this.endedValue) break;
        this.pausedValue = true;
        this.endedValue = true;
        if (this.durationValue > 0) this.currentTimeValue = this.durationValue;
        this.emitEvent("timeupdate");
        this.emitEvent("ended");
        break;
      }
      case "error": {
        this.pausedValue = true;
        this.errorValue = { code: 3, message: event.message || "mpv could not decode audio file" };
        this.emitEvent("error");
        break;
      }
      default: break;
    }
  }

  private openTrack(descriptor: MpvTrackDescriptor, startSeconds = 0): Promise<void> {
    if (this.destroyed || this.degraded || !descriptor?.filePath) return Promise.resolve();
    const seq = ++this.loadSequence;
    this.activeTrack = { ...descriptor };
    this.preloadedTrack = null;
    this.currentTimeValue = Math.max(0, Number.isFinite(startSeconds) ? startSeconds : 0);
    this.durationValue = Math.max(0, Number(descriptor.duration) || 0);
    this.endedValue = false;
    this.errorValue = null;
    this.readyStateValue = 1;
    this.emitEvent("loadstart");

    const task = (async () => {
      const ok = await this.ensureAvailable();
      if (!ok || seq !== this.loadSequence || this.destroyed || this.degraded) return;

      const result = await this.bridge?.mpvCommand?.({
        action: "load",
        trackId: descriptor.songId,
        filePath: descriptor.filePath,
        startSeconds: this.currentTimeValue,
        paused: this.pausedValue,
        volume: this.volumeValue,
        muted: this.mutedValue,
        speed: this.playbackRateValue,
        preservesPitch: this.preservesPitchValue,
        loopFile: this.loopFileValue
      });

      if (seq !== this.loadSequence || this.destroyed || this.degraded) return;

      if (!result?.ok) {
        if (result?.fileExists === false) {
          this.errorValue = { code: 2, message: result.error || "audio file not found" };
          this.pausedValue = true;
          this.emitEvent("error");
        } else if (/unavailable|not connected|timeout|exited/i.test(String(result?.error || ""))) {
          this.triggerFallback(result?.error || "mpv load failed");
        } else {
          this.errorValue = { code: 3, message: result?.error || "mpv could not open track" };
          this.pausedValue = true;
          this.emitEvent("error");
        }
        return;
      }

      this.activeGeneration = Number(result.generation || 0);
    })().finally(() => {
      if (this.pendingLoadPromise === task) {
        this.pendingLoadPromise = null;
      }
    });

    this.pendingLoadPromise = task;
    return task;
  }

  async preloadNext(descriptor: MpvTrackDescriptor): Promise<boolean> {
    if (this.loopFileValue) return false;
    if (this.destroyed || this.degraded || !descriptor?.filePath || !this.activeTrack) return false;
    if (
      this.preloadedTrack &&
      this.preloadedTrack.songId === descriptor.songId &&
      this.preloadedTrack.filePath === descriptor.filePath
    ) {
      return true;
    }
    if (!(await this.ensureAvailable())) return false;
    const result = await this.bridge?.mpvCommand?.({
      action: "preloadNext",
      trackId: descriptor.songId,
      filePath: descriptor.filePath
    });
    if (result?.ok) {
      this.preloadedTrack = { ...descriptor };
      return true;
    }
    return false;
  }

  clearNext(): void {
    this.preloadedTrack = null;
    if (this.destroyed || this.degraded) return;
    void this.bridge?.mpvCommand?.({ action: "clearNext" }).catch(() => undefined);
  }

  setLoopFile(enabled: boolean): void {
    const next = Boolean(enabled);
    if (next === this.loopFileValue) return;
    this.loopFileValue = next;
    if (next) this.preloadedTrack = null;
    if (!this.destroyed && !this.degraded) {
      void this.bridge?.mpvCommand?.({ action: "setLoopFile", loopFile: next }).catch(() => undefined);
    }
  }

  applyEffects(input: AudioEffectProfileInput): void {
    const profile = getAudioEffectProfile(input);
    const nextRate = clamp(profile.playbackRate, 0.25, 4);
    const nextPitch = profile.preservesPitch;
    if (nextRate === this.playbackRateValue && nextPitch === this.preservesPitchValue) return;
    this.playbackRateValue = nextRate;
    this.preservesPitchValue = nextPitch;
    if (!this.destroyed && !this.degraded) {
      void this.bridge?.mpvCommand?.({
        action: "setSpeed",
        speed: nextRate,
        preservesPitch: nextPitch
      }).catch(() => undefined);
    }
  }

  async play(): Promise<void> {
    if (this.destroyed || this.degraded) return;
    this.pausedValue = false;
    if (this.pendingLoadPromise) {
      await this.pendingLoadPromise;
      if (this.pausedValue || this.destroyed || this.degraded) return;
    }
    const ok = await this.ensureAvailable();
    if (!ok || this.pausedValue) return;
    if (this.endedValue && this.activeTrack) {
      this.endedValue = false;
      await this.openTrack(this.activeTrack, this.currentTimeValue);
      this.emitEvent("play");
      return;
    }
    const res = await this.bridge?.mpvCommand?.({ action: "play" });
    if (res && !res.ok && /unavailable|not connected|timeout/i.test(String(res.error || ""))) {
      this.triggerFallback(res.error || "mpv play failed");
      return;
    }
    this.emitEvent("play");
    if (this.readyStateValue >= 2) this.emitEvent("playing");
  }

  pause(): void {
    if (this.pausedValue) return;
    this.pausedValue = true;
    void this.bridge?.mpvCommand?.({ action: "pause" }).catch(() => undefined);
    this.emitEvent("pause");
  }

  seek(seconds: number): void {
    const maxDuration = this.durationValue > 0 ? this.durationValue : Number.POSITIVE_INFINITY;
    const target = clamp(Number(seconds) || 0, 0, maxDuration);
    this.currentTimeValue = target;
    if (this.endedValue) {
      this.emitEvent("timeupdate");
      this.emitEvent("seeked");
      return;
    }
    this.emitEvent("seeking");
    this.emitEvent("timeupdate");
    if (!this.activeTrack || this.degraded || this.destroyed) {
      this.emitEvent("seeked");
      return;
    }
    void this.bridge?.mpvCommand?.({ action: "seek", position: target }).then((res) => {
      if (!res?.ok) this.emitEvent("seeked");
    }).catch(() => this.emitEvent("seeked"));
  }

  private resolveDescriptorForUrl(url: string): MpvTrackDescriptor | null {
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
          engine.activeTrack = null;
          engine.activeGeneration = 0;
          engine.preloadedTrack = null;
          engine.durationValue = 0;
          engine.currentTimeValue = 0;
          engine.readyStateValue = 0;
          void engine.bridge?.mpvCommand?.({ action: "stop" }).catch(() => undefined);
          return;
        }
        const descriptor = engine.resolveDescriptorForUrl(normalized);
        if (!descriptor) return;
        if (!engine.errorValue && engine.activeTrack?.songId === descriptor.songId && engine.activeTrack.filePath === descriptor.filePath) {
          return;
        }
        void engine.openTrack(descriptor, 0);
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
        if (!engine.degraded) {
          void engine.bridge?.mpvCommand?.({ action: "setVolume", volume: safe }).catch(() => undefined);
        }
        engine.emitEvent("volumechange");
      },
      get muted() {
        return engine.mutedValue;
      },
      set muted(val: boolean) {
        const safe = Boolean(val);
        engine.mutedValue = safe;
        if (!engine.degraded) {
          void engine.bridge?.mpvCommand?.({ action: "setMuted", muted: safe }).catch(() => undefined);
        }
        engine.emitEvent("volumechange");
      },
      get playbackRate() {
        return engine.playbackRateValue;
      },
      set playbackRate(val: number) {
        const safe = clamp(Number(val) || 1, 0.25, 4);
        engine.playbackRateValue = safe;
        if (!engine.degraded) {
          void engine.bridge?.mpvCommand?.({
            action: "setSpeed",
            speed: safe,
            preservesPitch: engine.preservesPitchValue
          }).catch(() => undefined);
        }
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
        if (!engine.errorValue && engine.activeTrack?.songId === descriptor.songId && engine.activeTrack.filePath === descriptor.filePath) {
          return;
        }
        void engine.openTrack(descriptor, 0);
      },
      removeAttribute: (name: string) => {
        if (name === "src") {
          engine.srcValue = "";
          engine.activeTrack = null;
          engine.activeGeneration = 0;
          engine.preloadedTrack = null;
          engine.durationValue = 0;
          engine.currentTimeValue = 0;
          engine.readyStateValue = 0;
          void engine.bridge?.mpvCommand?.({ action: "stop" }).catch(() => undefined);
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
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.listeners.clear();
    void this.bridge?.mpvCommand?.({ action: "stop" }).catch(() => undefined);
  }
}
