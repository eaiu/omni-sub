/**
 * Computes Root-Mean-Square (RMS) normalized amplitude in [0, 1] for 16-bit signed PCM.
 */
export function computePcm16Rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const norm = samples[i]! / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Concatenates PCM16 chunks and wraps them in a standard RIFF/WAVE header (16kHz mono 16-bit).
 */
export function encodePcm16ToWav(chunks: Int16Array[], sampleRate = 16000): Uint8Array {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      view.setInt16(offset, chunk[i]!, true);
      offset += 2;
    }
  }

  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export interface VadChunk {
  pcmChunks: Int16Array[];
  startMs: number;
  endMs: number;
  durationMs: number;
  /** True when the chunk ended due to a hard maxChunkMs cut during continuous speech */
  hardCut?: boolean;
}

export interface VadChunkerOptions {
  sampleRate?: number;
  rmsThreshold: number;
  silenceMs: number;
  maxChunkMs: number;
  minSpeechMs?: number;
  preRollMs?: number;
  /** Adaptively track ambient noise floor so quiet lectures & noisy streams both segment cleanly. Default true. */
  adaptiveNoiseFloor?: boolean;
  /** Retained tail audio (ms) carried into next chunk on hard maxChunkMs cuts so boundary words aren't clipped. Default 160ms. */
  overlapMs?: number;
  /** After this much continuous speech (ms), commit early on a brief natural breath dip. Default 2000ms. */
  softDipAfterMs?: number;
}

/**
 * Adaptive energy-based VAD segmenter with:
 * - Pre-roll ring buffer so initial consonants are never clipped
 * - Adaptive ambient noise floor tracking (handles quiet lectures and loud game BGM)
 * - Natural breath-dip splitting during long non-stop monologues
 * - Acoustic overlap retention on hard maxChunkMs cuts (paired with text overlap dedup)
 */
export class VadChunker {
  private readonly sampleRate: number;
  private readonly minSpeechMs: number;
  private readonly preRollMs: number;
  private readonly adaptiveNoiseFloor: boolean;
  private readonly overlapMs: number;
  private readonly softDipAfterMs: number;

  private preRoll: Array<{ pcm: Int16Array; durationMs: number }> = [];
  private preRollTotalMs = 0;

  private activeChunks: Array<{ pcm: Int16Array; durationMs: number }> = [];
  private activeDurationMs = 0;
  private activeStartMs = 0;
  private trailingSilenceMs = 0;
  private dipDurationMs = 0;
  private recentPeakRms = 0;
  private noiseFloorRms: number;
  private noiseSampleCount = 0;
  private inSpeech = false;

  constructor(private readonly opts: VadChunkerOptions) {
    this.sampleRate = opts.sampleRate ?? 16000;
    this.minSpeechMs = opts.minSpeechMs ?? 350;
    this.preRollMs = opts.preRollMs ?? 240;
    this.adaptiveNoiseFloor = opts.adaptiveNoiseFloor ?? true;
    this.overlapMs = opts.overlapMs ?? 160;
    this.softDipAfterMs = opts.softDipAfterMs ?? 2000;
    this.noiseFloorRms = opts.rmsThreshold * 0.45;
  }

  private getEffectiveThreshold(): number {
    if (!this.adaptiveNoiseFloor || this.noiseSampleCount < 5) {
      return this.opts.rmsThreshold;
    }
    const minThresh = Math.min(this.opts.rmsThreshold, 0.0045);
    const maxThresh = Math.max(this.opts.rmsThreshold, this.opts.rmsThreshold * 2.4);
    const adapted = this.noiseFloorRms * 2.1;
    return Math.max(minThresh, Math.min(maxThresh, adapted));
  }

  push(pcm: Int16Array, videoTimeMs: number): {
    rms: number;
    isSpeech: boolean;
    committed?: VadChunk;
  } {
    const rms = computePcm16Rms(pcm);
    const frameDurationMs = (pcm.length / this.sampleRate) * 1000;
    const threshold = this.getEffectiveThreshold();
    const isSpeech = rms >= threshold;

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true;
        this.trailingSilenceMs = 0;
        this.dipDurationMs = 0;
        this.recentPeakRms = rms;
        this.activeChunks = this.preRoll.slice();
        this.activeDurationMs = this.preRollTotalMs;
        this.activeStartMs = Math.max(0, videoTimeMs - this.preRollTotalMs);
        this.preRoll = [];
        this.preRollTotalMs = 0;

        this.activeChunks.push({ pcm, durationMs: frameDurationMs });
        this.activeDurationMs += frameDurationMs;
      } else {
        // Track realistic non-zero ambient noise floor (ignore digital zeros)
        if (this.adaptiveNoiseFloor && rms > 0.0002 && rms < this.opts.rmsThreshold * 2) {
          this.noiseSampleCount += 1;
          this.noiseFloorRms =
            this.noiseSampleCount === 1 ? rms : this.noiseFloorRms * 0.9 + rms * 0.1;
        }
        this.pushPreRoll(pcm, frameDurationMs);
      }
      return { rms, isSpeech };
    }

    // Currently inside a speech segment
    this.activeChunks.push({ pcm, durationMs: frameDurationMs });
    this.activeDurationMs += frameDurationMs;
    this.recentPeakRms = Math.max(rms, this.recentPeakRms * 0.94);

    if (isSpeech) {
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += frameDurationMs;
    }

    // Track natural energy dip (brief breath between clauses even with background music)
    const dipCeiling = Math.max(threshold * 1.15, this.recentPeakRms * 0.3);
    if (this.activeDurationMs >= this.softDipAfterMs && rms < dipCeiling) {
      this.dipDurationMs += frameDurationMs;
    } else {
      this.dipDurationMs = 0;
    }

    const hitSilence = this.trailingSilenceMs >= this.opts.silenceMs;
    const hitSoftDip =
      this.activeDurationMs >= this.softDipAfterMs &&
      this.dipDurationMs >= Math.min(200, this.opts.silenceMs);
    const hitMaxLen = this.activeDurationMs >= this.opts.maxChunkMs;

    if (hitSilence || hitSoftDip || hitMaxLen) {
      const isHardCut = hitMaxLen && !hitSilence && !hitSoftDip;
      const committed = this.commit(videoTimeMs, isHardCut);
      return { rms, isSpeech, committed };
    }

    return { rms, isSpeech };
  }

  flush(videoTimeMs: number): VadChunk | undefined {
    if (!this.inSpeech || this.activeChunks.length === 0) {
      this.reset();
      return undefined;
    }
    return this.commit(videoTimeMs, false);
  }

  reset(): void {
    this.preRoll = [];
    this.preRollTotalMs = 0;
    this.activeChunks = [];
    this.activeDurationMs = 0;
    this.trailingSilenceMs = 0;
    this.dipDurationMs = 0;
    this.recentPeakRms = 0;
    this.inSpeech = false;
  }

  private pushPreRoll(pcm: Int16Array, durationMs: number): void {
    this.preRoll.push({ pcm, durationMs });
    this.preRollTotalMs += durationMs;
    while (this.preRollTotalMs > this.preRollMs && this.preRoll.length > 1) {
      const dropped = this.preRoll.shift()!;
      this.preRollTotalMs -= dropped.durationMs;
    }
  }

  private commit(endMs: number, hardCut: boolean): VadChunk | undefined {
    const entries = this.activeChunks;
    const durationMs = this.activeDurationMs;
    const startMs = this.activeStartMs;

    this.activeChunks = [];
    this.activeDurationMs = 0;
    this.trailingSilenceMs = 0;
    this.dipDurationMs = 0;
    this.recentPeakRms = 0;
    this.inSpeech = false;

    // On a hard maxChunkMs cut during continuous speech, retain the final ~160ms as pre-roll
    // so words straddling the cut boundary are not chopped in half.
    if (hardCut && this.overlapMs > 0 && entries.length > 1) {
      let retainedMs = 0;
      const tail: Array<{ pcm: Int16Array; durationMs: number }> = [];
      for (let i = entries.length - 1; i >= 0 && retainedMs < this.overlapMs; i--) {
        const item = entries[i]!;
        tail.unshift(item);
        retainedMs += item.durationMs;
      }
      this.preRoll = tail;
      this.preRollTotalMs = retainedMs;
    }

    if (durationMs < this.minSpeechMs) {
      return undefined;
    }

    return {
      pcmChunks: entries.map((e) => e.pcm),
      startMs,
      endMs: Math.max(startMs + durationMs, endMs),
      durationMs,
      hardCut
    };
  }
}
