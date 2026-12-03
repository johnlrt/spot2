export const DEFAULT_PCM_SAMPLE_RATE = 48000;
export const DEFAULT_RING_CAPACITY_FRAMES = DEFAULT_PCM_SAMPLE_RATE * 4;
export const ANTI_CLICK_FADE_FRAMES = 192; // 4 ms at 48 kHz

export type DualDeckMixerEvent =
  | { type: "gapless-advance"; fromGeneration: number; toGeneration: number }
  | { type: "crossfade-complete"; fromGeneration: number; toGeneration: number }
  | { type: "ended"; generation: number };

export class PcmRingBuffer {
  readonly capacityFrames: number;
  private readonly buffer: Float32Array;
  private readIndex = 0;
  private writeIndex = 0;
  private available = 0;
  private totalConsumedFrames = 0;

  constructor(capacityFrames = DEFAULT_RING_CAPACITY_FRAMES) {
    this.capacityFrames = Math.max(256, Math.floor(capacityFrames));
    this.buffer = new Float32Array(this.capacityFrames * 2);
  }

  get availableFrames(): number {
    return this.available;
  }

  get freeFrames(): number {
    return this.capacityFrames - this.available;
  }

  get consumedFrames(): number {
    return this.totalConsumedFrames;
  }

  reset(initialConsumedFrames = 0): void {
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.totalConsumedFrames = Math.max(0, Math.floor(initialConsumedFrames));
  }

  pushInterleaved(samples: Float32Array, frameOffset = 0, frameCount?: number): number {
    const totalInputFrames = Math.floor((samples.length - frameOffset * 2) / 2);
    const requested = frameCount === undefined ? totalInputFrames : Math.min(totalInputFrames, Math.floor(frameCount));
    const toWrite = Math.min(Math.max(0, requested), this.freeFrames);
    if (toWrite <= 0) return 0;

    const firstPart = Math.min(toWrite, this.capacityFrames - this.writeIndex);
    const secondPart = toWrite - firstPart;
    const srcStart = frameOffset * 2;

    if (firstPart > 0) {
      this.buffer.set(samples.subarray(srcStart, srcStart + firstPart * 2), this.writeIndex * 2);
    }
    if (secondPart > 0) {
      this.buffer.set(samples.subarray(srcStart + firstPart * 2, srcStart + toWrite * 2), 0);
    }

    this.writeIndex = (this.writeIndex + toWrite) % this.capacityFrames;
    this.available += toWrite;
    return toWrite;
  }

  readSample(frameOffset: number, channel: 0 | 1): number {
    if (frameOffset < 0 || frameOffset >= this.available) return 0;
    const idx = (this.readIndex + frameOffset) % this.capacityFrames;
    return this.buffer[idx * 2 + channel];
  }

  consumeFrames(count: number): number {
    const toConsume = Math.min(this.available, Math.max(0, Math.floor(count)));
    if (toConsume <= 0) return 0;
    this.readIndex = (this.readIndex + toConsume) % this.capacityFrames;
    this.available -= toConsume;
    this.totalConsumedFrames += toConsume;
    return toConsume;
  }
}

export interface PcmDeckState {
  generation: number;
  ring: PcmRingBuffer;
  eof: boolean;
  startFrame: number;
  durationFrames: number;
  fracPos: number;
}

function createDeckState(capacityFrames: number): PcmDeckState {
  return {
    generation: 0,
    ring: new PcmRingBuffer(capacityFrames),
    eof: false,
    startFrame: 0,
    durationFrames: 0,
    fracPos: 0
  };
}

export class DualDeckPcmMixer {
  readonly sampleRate: number;
  readonly deckA: PcmDeckState;
  readonly deckB: PcmDeckState;

  playing = false;
  targetVolume = 1;
  currentVolume = 1;
  playbackRate = 1;
  gaplessArmed = false;

  crossfadeActive = false;
  crossfadeTotalFrames = 0;
  crossfadeElapsedFrames = 0;

  private envelope = 0;
  private endedEmittedGeneration = 0;

  constructor(sampleRate = DEFAULT_PCM_SAMPLE_RATE, capacityFrames = DEFAULT_RING_CAPACITY_FRAMES) {
    this.sampleRate = sampleRate;
    this.deckA = createDeckState(capacityFrames);
    this.deckB = createDeckState(capacityFrames);
  }

  resetDeck(deck: "A" | "B", generation: number, startFrame = 0, durationFrames = 0): void {
    const target = deck === "A" ? this.deckA : this.deckB;
    target.generation = generation;
    target.eof = false;
    target.startFrame = Math.max(0, Math.floor(startFrame));
    target.durationFrames = Math.max(0, Math.floor(durationFrames));
    target.fracPos = 0;
    target.ring.reset(target.startFrame);
    if (deck === "A") {
      this.endedEmittedGeneration = 0;
      this.crossfadeActive = false;
      this.crossfadeTotalFrames = 0;
      this.crossfadeElapsedFrames = 0;
    } else {
      this.gaplessArmed = false;
    }
  }

  pushDeckSamples(deck: "A" | "B", generation: number, samples: Float32Array): number {
    const target = deck === "A" ? this.deckA : this.deckB;
    if (target.generation !== generation) return 0;
    return target.ring.pushInterleaved(samples);
  }

  markDeckEof(deck: "A" | "B", generation: number): void {
    const target = deck === "A" ? this.deckA : this.deckB;
    if (target.generation === generation) {
      target.eof = true;
    }
  }

  setPlaying(nextPlaying: boolean): void {
    this.playing = Boolean(nextPlaying);
    if (this.playing && this.deckA.eof && this.deckA.ring.availableFrames === 0 && !this.gaplessArmed) {
      this.playing = false;
    }
  }

  setVolume(volume: number): void {
    const safe = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1;
    this.targetVolume = safe;
  }

  setPlaybackRate(rate: number): void {
    const safe = Number.isFinite(rate) ? Math.max(0.25, Math.min(4, rate)) : 1;
    this.playbackRate = safe;
  }

  armGapless(generation: number): void {
    this.gaplessArmed = this.deckB.generation === generation;
  }

  startCrossfade(durationSeconds: number, generation: number): boolean {
    if (this.deckB.generation !== generation) return false;
    this.crossfadeActive = true;
    this.crossfadeTotalFrames = Math.max(1, Math.round(Math.max(0.1, durationSeconds) * this.sampleRate));
    this.crossfadeElapsedFrames = 0;
    this.gaplessArmed = false;
    return true;
  }

  getDeckATimeSeconds(): number {
    return (this.deckA.ring.consumedFrames + this.deckA.fracPos) / this.sampleRate;
  }

  private promoteDeckB(): number {
    const fromGen = this.deckA.generation;
    const toGen = this.deckB.generation;

    // Move B's ring state into A without allocating
    const oldARing = this.deckA.ring;
    this.deckA.generation = this.deckB.generation;
    this.deckA.ring = this.deckB.ring;
    this.deckA.eof = this.deckB.eof;
    this.deckA.startFrame = this.deckB.startFrame;
    this.deckA.durationFrames = this.deckB.durationFrames;
    this.deckA.fracPos = this.deckB.fracPos;

    oldARing.reset(0);
    this.deckB.generation = 0;
    this.deckB.ring = oldARing;
    this.deckB.eof = false;
    this.deckB.startFrame = 0;
    this.deckB.durationFrames = 0;
    this.deckB.fracPos = 0;

    this.gaplessArmed = false;
    this.crossfadeActive = false;
    this.crossfadeTotalFrames = 0;
    this.crossfadeElapsedFrames = 0;
    this.endedEmittedGeneration = 0;
    return fromGen !== toGen ? toGen : toGen;
  }

  private readDeckSamplePair(deck: PcmDeckState): [number, number] | null {
    const avail = deck.ring.availableFrames;
    if (avail <= 0) return null;

    if (this.playbackRate === 1) {
      const l = deck.ring.readSample(0, 0);
      const r = deck.ring.readSample(0, 1);
      deck.ring.consumeFrames(1);
      deck.fracPos = 0;
      return [l, r];
    }

    const i0 = Math.floor(deck.fracPos);
    if (i0 >= avail) {
      const consumed = deck.ring.consumeFrames(avail);
      deck.fracPos = Math.max(0, deck.fracPos - consumed);
      return null;
    }
    const i1 = Math.min(avail - 1, i0 + 1);
    const frac = deck.fracPos - i0;
    const l = deck.ring.readSample(i0, 0) * (1 - frac) + deck.ring.readSample(i1, 0) * frac;
    const r = deck.ring.readSample(i0, 1) * (1 - frac) + deck.ring.readSample(i1, 1) * frac;
    deck.fracPos += this.playbackRate;
    const whole = Math.floor(deck.fracPos);
    if (whole > 0) {
      const consumed = deck.ring.consumeFrames(whole);
      deck.fracPos -= consumed;
    }
    return [l, r];
  }

  render(outLeft: Float32Array, outRight: Float32Array): DualDeckMixerEvent[] {
    const frames = outLeft.length;
    const events: DualDeckMixerEvent[] = [];
    const envStep = 1 / ANTI_CLICK_FADE_FRAMES;
    const volStep = 1 / 128;

    for (let s = 0; s < frames; s++) {
      this.currentVolume += (this.targetVolume - this.currentVolume) * volStep;

      if (!this.playing) {
        if (this.envelope > 0) {
          this.envelope = Math.max(0, this.envelope - envStep);
          const pair = this.readDeckSamplePair(this.deckA);
          const amp = this.envelope * this.currentVolume;
          outLeft[s] = pair ? pair[0] * amp : 0;
          outRight[s] = pair ? pair[1] * amp : 0;
        } else {
          outLeft[s] = 0;
          outRight[s] = 0;
        }
        continue;
      }

      this.envelope = Math.min(1, this.envelope + envStep);
      const amp = this.envelope * this.currentVolume;

      if (this.crossfadeActive && this.deckB.generation > 0) {
        if (this.deckA.ring.availableFrames === 0 && this.deckA.eof && !this.crossfadeActive) {
          // handled below
        }
        const pairA = this.readDeckSamplePair(this.deckA);
        const pairB = this.readDeckSamplePair(this.deckB);
        const progress = Math.min(1, this.crossfadeElapsedFrames / Math.max(1, this.crossfadeTotalFrames));
        const gainA = Math.cos(progress * Math.PI * 0.5);
        const gainB = Math.sin(progress * Math.PI * 0.5);

        const aL = pairA ? pairA[0] : 0;
        const aR = pairA ? pairA[1] : 0;
        const bL = pairB ? pairB[0] : 0;
        const bR = pairB ? pairB[1] : 0;

        outLeft[s] = (aL * gainA + bL * gainB) * amp;
        outRight[s] = (aR * gainA + bR * gainB) * amp;

        this.crossfadeElapsedFrames += 1;
        if (this.crossfadeElapsedFrames >= this.crossfadeTotalFrames) {
          const fromGeneration = this.deckA.generation;
          const toGeneration = this.promoteDeckB();
          events.push({ type: "crossfade-complete", fromGeneration, toGeneration });
        }
        continue;
      }

      if (this.deckA.ring.availableFrames === 0 && this.deckA.eof) {
        if (this.gaplessArmed && this.deckB.generation > 0 && (this.deckB.ring.availableFrames > 0 || !this.deckB.eof)) {
          const fromGeneration = this.deckA.generation;
          const toGeneration = this.promoteDeckB();
          events.push({ type: "gapless-advance", fromGeneration, toGeneration });
        } else {
          this.playing = false;
          this.envelope = 0;
          outLeft[s] = 0;
          outRight[s] = 0;
          if (this.deckA.generation > 0 && this.endedEmittedGeneration !== this.deckA.generation) {
            this.endedEmittedGeneration = this.deckA.generation;
            events.push({ type: "ended", generation: this.deckA.generation });
          }
          continue;
        }
      }

      const pair = this.readDeckSamplePair(this.deckA);
      if (pair) {
        outLeft[s] = pair[0] * amp;
        outRight[s] = pair[1] * amp;
      } else {
        outLeft[s] = 0;
        outRight[s] = 0;
      }
    }

    return events;
  }
}
