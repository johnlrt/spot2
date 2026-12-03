// Clean-room Dual-Deck Real-Time PCM AudioWorkletProcessor ("localtify-pcm-engine").
// Served statically under 'self' so strict CSP script-src 'self' stays intact.

const PCM_SAMPLE_RATE = 48000;
const RING_CAPACITY_FRAMES = PCM_SAMPLE_RATE * 4;
const ANTI_CLICK_FADE_FRAMES = 192;
const PROGRESS_INTERVAL_FRAMES = 2400; // ~20 Hz at 48 kHz
const NEED_DATA_THRESHOLD_FRAMES = PCM_SAMPLE_RATE * 2;

class WorkletRingBuffer {
  constructor(capacityFrames = RING_CAPACITY_FRAMES) {
    this.capacityFrames = capacityFrames;
    this.buffer = new Float32Array(capacityFrames * 2);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.availableFrames = 0;
    this.consumedFrames = 0;
  }

  get freeFrames() {
    return this.capacityFrames - this.availableFrames;
  }

  reset(initialConsumedFrames = 0) {
    this.readIndex = 0;
    this.writeIndex = 0;
    this.availableFrames = 0;
    this.consumedFrames = Math.max(0, Math.floor(initialConsumedFrames));
  }

  pushInterleaved(samples) {
    const totalInputFrames = Math.floor(samples.length / 2);
    const toWrite = Math.min(totalInputFrames, this.freeFrames);
    if (toWrite <= 0) return 0;

    const firstPart = Math.min(toWrite, this.capacityFrames - this.writeIndex);
    const secondPart = toWrite - firstPart;

    if (firstPart > 0) {
      this.buffer.set(samples.subarray(0, firstPart * 2), this.writeIndex * 2);
    }
    if (secondPart > 0) {
      this.buffer.set(samples.subarray(firstPart * 2, toWrite * 2), 0);
    }

    this.writeIndex = (this.writeIndex + toWrite) % this.capacityFrames;
    this.availableFrames += toWrite;
    return toWrite;
  }

  readSample(frameOffset, channel) {
    if (frameOffset < 0 || frameOffset >= this.availableFrames) return 0;
    const idx = (this.readIndex + frameOffset) % this.capacityFrames;
    return this.buffer[idx * 2 + channel];
  }

  consumeFrames(count) {
    const toConsume = Math.min(this.availableFrames, Math.max(0, Math.floor(count)));
    if (toConsume <= 0) return 0;
    this.readIndex = (this.readIndex + toConsume) % this.capacityFrames;
    this.availableFrames -= toConsume;
    this.consumedFrames += toConsume;
    return toConsume;
  }
}

function createDeckState() {
  return {
    generation: 0,
    ring: new WorkletRingBuffer(RING_CAPACITY_FRAMES),
    eof: false,
    startFrame: 0,
    durationFrames: 0,
    fracPos: 0,
    lastNeedSignalAvail: -1
  };
}

class LocaltifyPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.deckA = createDeckState();
    this.deckB = createDeckState();
    this.playing = false;
    this.targetVolume = 1;
    this.currentVolume = 1;
    this.playbackRate = 1;
    this.gaplessArmed = false;
    this.crossfadeActive = false;
    this.crossfadeTotalFrames = 0;
    this.crossfadeElapsedFrames = 0;
    this.envelope = 0;
    this.endedEmittedGeneration = 0;
    this.framesSinceProgress = 0;

    this.port.onmessage = (event) => this.handleMessage(event.data);
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const target = msg.deck === "B" ? this.deckB : this.deckA;

    switch (msg.type) {
      case "reset": {
        const gen = Number(msg.generation) || 0;
        const startFrame = Math.max(0, Math.floor((Number(msg.startSeconds) || 0) * PCM_SAMPLE_RATE));
        const durationFrames = Math.max(0, Math.floor((Number(msg.durationSeconds) || 0) * PCM_SAMPLE_RATE));
        target.generation = gen;
        target.eof = false;
        target.startFrame = startFrame;
        target.durationFrames = durationFrames;
        target.fracPos = 0;
        target.lastNeedSignalAvail = -1;
        target.ring.reset(startFrame);
        if (target === this.deckA) {
          this.endedEmittedGeneration = 0;
          this.crossfadeActive = false;
          this.crossfadeTotalFrames = 0;
          this.crossfadeElapsedFrames = 0;
          if (msg.autoPlay === true) this.playing = true;
          else if (msg.autoPlay === false) this.playing = false;
        } else {
          this.gaplessArmed = false;
        }
        this.signalNeedData(msg.deck === "B" ? "B" : "A", target);
        break;
      }
      case "chunk": {
        if (target.generation !== msg.generation) return;
        const samples = msg.samples instanceof Float32Array ? msg.samples : new Float32Array(msg.samples);
        const written = target.ring.pushInterleaved(samples);
        target.lastNeedSignalAvail = target.ring.availableFrames;
        this.port.postMessage({
          type: "chunk-ack",
          deck: msg.deck === "B" ? "B" : "A",
          generation: target.generation,
          writtenFrames: written,
          freeFrames: target.ring.freeFrames,
          availableFrames: target.ring.availableFrames
        });
        break;
      }
      case "eof": {
        if (target.generation === msg.generation) {
          target.eof = true;
        }
        break;
      }
      case "play": {
        this.playing = true;
        break;
      }
      case "pause": {
        this.playing = false;
        break;
      }
      case "set-volume": {
        const v = Number(msg.volume);
        if (Number.isFinite(v)) this.targetVolume = Math.max(0, Math.min(1, v));
        break;
      }
      case "set-rate": {
        const r = Number(msg.rate);
        if (Number.isFinite(r)) this.playbackRate = Math.max(0.25, Math.min(4, r));
        break;
      }
      case "arm-gapless": {
        this.gaplessArmed = Boolean(msg.armed) && this.deckB.generation === msg.generation;
        break;
      }
      case "start-crossfade": {
        if (this.deckB.generation !== msg.generation) return;
        const seconds = Math.max(0.1, Number(msg.durationSeconds) || 3);
        this.crossfadeActive = true;
        this.crossfadeTotalFrames = Math.max(1, Math.round(seconds * PCM_SAMPLE_RATE));
        this.crossfadeElapsedFrames = 0;
        this.gaplessArmed = false;
        break;
      }
      case "clear-b": {
        this.deckB.generation = 0;
        this.deckB.eof = false;
        this.deckB.ring.reset(0);
        this.deckB.fracPos = 0;
        this.gaplessArmed = false;
        this.crossfadeActive = false;
        this.crossfadeTotalFrames = 0;
        this.crossfadeElapsedFrames = 0;
        break;
      }
      case "promote-b": {
        if (this.deckB.generation > 0) {
          const fromGeneration = this.deckA.generation;
          const toGeneration = this.promoteDeckB();
          if (msg.silent !== true) {
            this.port.postMessage({ type: "gapless-advance", fromGeneration, toGeneration });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  signalNeedData(deckName, deck) {
    if (deck.generation <= 0 || deck.eof) return;
    if (deck.ring.availableFrames <= NEED_DATA_THRESHOLD_FRAMES && deck.ring.freeFrames > 0) {
      if (deck.lastNeedSignalAvail !== deck.ring.availableFrames) {
        deck.lastNeedSignalAvail = deck.ring.availableFrames;
        this.port.postMessage({
          type: "need-data",
          deck: deckName,
          generation: deck.generation,
          freeFrames: deck.ring.freeFrames,
          availableFrames: deck.ring.availableFrames
        });
      }
    }
  }

  promoteDeckB() {
    const oldRing = this.deckA.ring;
    const nextGen = this.deckB.generation;
    this.deckA.generation = nextGen;
    this.deckA.ring = this.deckB.ring;
    this.deckA.eof = this.deckB.eof;
    this.deckA.startFrame = this.deckB.startFrame;
    this.deckA.durationFrames = this.deckB.durationFrames;
    this.deckA.fracPos = this.deckB.fracPos;
    this.deckA.lastNeedSignalAvail = -1;

    oldRing.reset(0);
    this.deckB.generation = 0;
    this.deckB.ring = oldRing;
    this.deckB.eof = false;
    this.deckB.startFrame = 0;
    this.deckB.durationFrames = 0;
    this.deckB.fracPos = 0;
    this.deckB.lastNeedSignalAvail = -1;

    this.gaplessArmed = false;
    this.crossfadeActive = false;
    this.crossfadeTotalFrames = 0;
    this.crossfadeElapsedFrames = 0;
    this.endedEmittedGeneration = 0;
    return nextGen;
  }

  readSamplePair(deck) {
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

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outLeft = output[0];
    const outRight = output[1] || outLeft;
    const frames = outLeft.length;
    const envStep = 1 / ANTI_CLICK_FADE_FRAMES;
    const volStep = 1 / 128;

    for (let s = 0; s < frames; s++) {
      this.currentVolume += (this.targetVolume - this.currentVolume) * volStep;

      if (!this.playing) {
        if (this.envelope > 0) {
          this.envelope = Math.max(0, this.envelope - envStep);
          const pair = this.readSamplePair(this.deckA);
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
        const pairA = this.readSamplePair(this.deckA);
        const pairB = this.readSamplePair(this.deckB);
        const progress = Math.min(1, this.crossfadeElapsedFrames / Math.max(1, this.crossfadeTotalFrames));
        const gainA = Math.cos(progress * Math.PI * 0.5);
        const gainB = Math.sin(progress * Math.PI * 0.5);
        outLeft[s] = ((pairA ? pairA[0] : 0) * gainA + (pairB ? pairB[0] : 0) * gainB) * amp;
        outRight[s] = ((pairA ? pairA[1] : 0) * gainA + (pairB ? pairB[1] : 0) * gainB) * amp;
        this.crossfadeElapsedFrames += 1;
        if (this.crossfadeElapsedFrames >= this.crossfadeTotalFrames) {
          const fromGeneration = this.deckA.generation;
          const toGeneration = this.promoteDeckB();
          this.port.postMessage({ type: "crossfade-complete", fromGeneration, toGeneration });
        }
        continue;
      }

      if (this.deckA.ring.availableFrames === 0 && this.deckA.eof) {
        if (this.gaplessArmed && this.deckB.generation > 0 && (this.deckB.ring.availableFrames > 0 || !this.deckB.eof)) {
          const fromGeneration = this.deckA.generation;
          const toGeneration = this.promoteDeckB();
          this.port.postMessage({ type: "gapless-advance", fromGeneration, toGeneration });
        } else {
          this.playing = false;
          this.envelope = 0;
          outLeft[s] = 0;
          outRight[s] = 0;
          if (this.deckA.generation > 0 && this.endedEmittedGeneration !== this.deckA.generation) {
            this.endedEmittedGeneration = this.deckA.generation;
            this.port.postMessage({ type: "ended", generation: this.deckA.generation });
          }
          continue;
        }
      }

      const pair = this.readSamplePair(this.deckA);
      if (pair) {
        outLeft[s] = pair[0] * amp;
        outRight[s] = pair[1] * amp;
      } else {
        outLeft[s] = 0;
        outRight[s] = 0;
      }
    }

    this.signalNeedData("A", this.deckA);
    this.signalNeedData("B", this.deckB);

    this.framesSinceProgress += frames;
    if (this.playing && this.framesSinceProgress >= PROGRESS_INTERVAL_FRAMES && this.deckA.generation > 0) {
      this.framesSinceProgress = 0;
      this.port.postMessage({
        type: "progress",
        generation: this.deckA.generation,
        currentTime: (this.deckA.ring.consumedFrames + this.deckA.fracPos) / PCM_SAMPLE_RATE,
        availableFrames: this.deckA.ring.availableFrames
      });
    }

    return true;
  }
}

registerProcessor("localtify-pcm-engine", LocaltifyPcmProcessor);
