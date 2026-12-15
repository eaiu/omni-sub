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
}

export interface VadChunkerOptions {
  sampleRate?: number;
  rmsThreshold: number;
  silenceMs: number;
  maxChunkMs: number;
  minSpeechMs?: number;
  preRollMs?: number;
}

/**
 * Energy-based VAD segmenter with a pre-roll ring buffer so initial consonants are never clipped.
 * Splits continuous audio into natural speech utterances at pauses or maxChunkMs boundaries.
 */
export class VadChunker {
  private readonly sampleRate: number;
  private readonly minSpeechMs: number;
  private readonly preRollMs: number;

  private preRoll: Array<{ pcm: Int16Array; durationMs: number }> = [];
  private preRollTotalMs = 0;

  private activeChunks: Int16Array[] = [];
  private activeDurationMs = 0;
  private activeStartMs = 0;
  private trailingSilenceMs = 0;
  private inSpeech = false;

  constructor(private readonly opts: VadChunkerOptions) {
    this.sampleRate = opts.sampleRate ?? 16000;
    this.minSpeechMs = opts.minSpeechMs ?? 350;
    this.preRollMs = opts.preRollMs ?? 240;
  }

  push(pcm: Int16Array, videoTimeMs: number): {
    rms: number;
    isSpeech: boolean;
    committed?: VadChunk;
  } {
    const rms = computePcm16Rms(pcm);
    const frameDurationMs = (pcm.length / this.sampleRate) * 1000;
    const isSpeech = rms >= this.opts.rmsThreshold;

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true;
        this.trailingSilenceMs = 0;
        this.activeChunks = this.preRoll.map((p) => p.pcm);
        this.activeDurationMs = this.preRollTotalMs;
        this.activeStartMs = Math.max(0, videoTimeMs - this.preRollTotalMs);
        this.preRoll = [];
        this.preRollTotalMs = 0;

        this.activeChunks.push(pcm);
        this.activeDurationMs += frameDurationMs;
      } else {
        this.preRoll.push({ pcm, durationMs: frameDurationMs });
        this.preRollTotalMs += frameDurationMs;
        while (this.preRollTotalMs > this.preRollMs && this.preRoll.length > 1) {
          const dropped = this.preRoll.shift()!;
          this.preRollTotalMs -= dropped.durationMs;
        }
      }
      return { rms, isSpeech };
    }

    // Currently inside a speech segment
    this.activeChunks.push(pcm);
    this.activeDurationMs += frameDurationMs;

    if (isSpeech) {
      this.trailingSilenceMs = 0;
    } else {
      this.trailingSilenceMs += frameDurationMs;
    }

    const hitSilence = this.trailingSilenceMs >= this.opts.silenceMs;
    const hitMaxLen = this.activeDurationMs >= this.opts.maxChunkMs;

    if (hitSilence || hitMaxLen) {
      const committed = this.commit(videoTimeMs);
      return { rms, isSpeech, committed };
    }

    return { rms, isSpeech };
  }

  flush(videoTimeMs: number): VadChunk | undefined {
    if (!this.inSpeech || this.activeChunks.length === 0) {
      this.reset();
      return undefined;
    }
    return this.commit(videoTimeMs);
  }

  reset(): void {
    this.preRoll = [];
    this.preRollTotalMs = 0;
    this.activeChunks = [];
    this.activeDurationMs = 0;
    this.trailingSilenceMs = 0;
    this.inSpeech = false;
  }

  private commit(endMs: number): VadChunk | undefined {
    const chunks = this.activeChunks;
    const durationMs = this.activeDurationMs;
    const startMs = this.activeStartMs;

    this.activeChunks = [];
    this.activeDurationMs = 0;
    this.trailingSilenceMs = 0;
    this.inSpeech = false;

    if (durationMs < this.minSpeechMs) {
      return undefined;
    }

    return {
      pcmChunks: chunks,
      startMs,
      endMs: Math.max(startMs + durationMs, endMs),
      durationMs
    };
  }
}
