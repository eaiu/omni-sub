import type { TrackCueSeed } from './lookahead-pretranslator.js';
import { CircuitBreaker, isAbortError } from './resilience.js';

export interface VodAudioSegmentTarget {
  index: number;
  url: string;
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface VodAudioLookaheadConfig {
  /** Seconds ahead of current playback position to decode & transcribe (default: 45s) */
  lookaheadSec: number;
  /** Seconds behind playback position to include on mid-segment seeks (default: 2s) */
  lookbehindSec?: number;
  /** Max concurrent audio segments fetched & transcribed in parallel (default: 2) */
  concurrency?: number;
}

export interface VodAudioLookaheadDeps {
  /** Fetches, demuxes, decodes, and runs ASR on one future VOD audio segment */
  processSegment: (
    segment: VodAudioSegmentTarget,
    signal: AbortSignal
  ) => Promise<TrackCueSeed[]>;
  /** Called as soon as a segment finishes ASR so cues immediately enter LookaheadPretranslator */
  onSegmentSeeds: (trackId: string, seeds: TrackCueSeed[], segment: VodAudioSegmentTarget) => void;
  onProgress?: (doneSegments: number, totalSegments: number) => void;
  onError?: (err: Error, segmentIndex: number) => void;
}

/**
 * Pure domain scheduler for L3-VOD Audio Look-Ahead ("Subtitle Ahead of Playback"):
 * - Fetches & transcribes future VOD audio segments 30-60s ahead of `video.currentTime`
 *   without delaying or re-encoding a single video frame!
 * - Aborts out-of-window segments instantaneously on user seek and prioritizes the seek target.
 * - Feeds timestamped `TrackCueSeed[]` directly into `LookaheadPretranslator.appendSeeds()`
 *   for packed SSE batch translation and persistent IndexedDB caching.
 */
export class VodAudioLookaheadScheduler {
  private trackId: string | null = null;
  private segments: VodAudioSegmentTarget[] = [];
  private completedIndices = new Set<number>();
  private failedIndices = new Set<number>();
  private inFlight = new Map<number, AbortController>();
  private readonly breaker = new CircuitBreaker(4, 6000);
  private currentTimeMs = 0;
  private generation = 0;
  private config: VodAudioLookaheadConfig;

  constructor(private readonly deps: VodAudioLookaheadDeps, config: VodAudioLookaheadConfig) {
    this.config = config;
  }

  hasPlaylist(): boolean {
    return this.trackId !== null && this.segments.length > 0;
  }

  getActiveTrackId(): string | null {
    return this.trackId;
  }

  getProgress(): { doneSegments: number; totalSegments: number } {
    return {
      doneSegments: this.completedIndices.size,
      totalSegments: this.segments.length
    };
  }

  updateConfig(patch: Partial<VodAudioLookaheadConfig>): void {
    this.config = { ...this.config, ...patch };
    if (this.hasPlaylist()) {
      this.schedule();
    }
  }

  loadPlaylist(
    trackId: string,
    segments: VodAudioSegmentTarget[],
    initialTimeMs = 0
  ): void {
    this.abortAll();
    this.generation += 1;
    this.trackId = trackId;
    this.segments = segments.slice().sort((a, b) => a.startMs - b.startMs);
    this.completedIndices.clear();
    this.failedIndices.clear();
    this.breaker.reset();
    this.currentTimeMs = Math.max(0, initialTimeMs);
    this.deps.onProgress?.(0, this.segments.length);
    this.schedule();
  }

  updatePlaybackTime(timeMs: number, seeking = false): void {
    this.currentTimeMs = Math.max(0, timeMs);
    if (!this.hasPlaylist()) return;

    if (seeking) {
      const { windowStart, windowEnd } = this.getWindowBounds();
      for (const [segIdx, abort] of this.inFlight.entries()) {
        const seg = this.segments[segIdx];
        if (!seg || seg.endMs < windowStart || seg.startMs > windowEnd) {
          abort.abort();
          this.inFlight.delete(segIdx);
        }
      }
      this.failedIndices.clear();
      this.breaker.reset();
    }

    this.schedule();
  }

  /**
   * Returns true if every audio segment covering `[playbackTimeMs, playbackTimeMs + leadSec]`
   * has completed ASR transcription (or failed safely so buffer lock doesn't hang forever).
   */
  isLeadTranscribed(playbackTimeMs: number, leadSec: number): boolean {
    if (!this.hasPlaylist()) return true;
    const leadStart = Math.max(0, playbackTimeMs - 1000);
    const leadEnd = playbackTimeMs + Math.max(2, leadSec) * 1000;
    for (const seg of this.segments) {
      if (seg.endMs < leadStart) continue;
      if (seg.startMs > leadEnd) break;
      if (!this.completedIndices.has(seg.index) && !this.failedIndices.has(seg.index)) {
        return false;
      }
    }
    return true;
  }

  clear(): void {
    this.abortAll();
    this.generation += 1;
    this.trackId = null;
    this.segments = [];
    this.completedIndices.clear();
    this.failedIndices.clear();
    this.deps.onProgress?.(0, 0);
  }

  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private getWindowBounds(): { windowStart: number; windowEnd: number } {
    const lookbehindMs = Math.max(0, (this.config.lookbehindSec ?? 2) * 1000);
    const lookaheadMs = Math.max(10, this.config.lookaheadSec) * 1000;
    return {
      windowStart: Math.max(0, this.currentTimeMs - lookbehindMs),
      windowEnd: this.currentTimeMs + lookaheadMs
    };
  }

  private abortAll(): void {
    for (const abort of this.inFlight.values()) {
      abort.abort();
    }
    this.inFlight.clear();
  }

  private schedule(): void {
    if (!this.hasPlaylist() || !this.breaker.canAttempt()) return;
    const maxConcurrency = Math.max(1, this.config.concurrency ?? 2);
    const { windowStart, windowEnd } = this.getWindowBounds();
    const gen = this.generation;

    while (this.inFlight.size < maxConcurrency) {
      let nextSeg: VodAudioSegmentTarget | null = null;
      for (const seg of this.segments) {
        if (seg.endMs < windowStart) continue;
        if (seg.startMs > windowEnd) break;
        if (
          this.completedIndices.has(seg.index) ||
          this.inFlight.has(seg.index) ||
          this.failedIndices.has(seg.index)
        ) {
          continue;
        }
        nextSeg = seg;
        break;
      }

      if (!nextSeg) break;
      this.launchSegment(nextSeg, gen);
    }
  }

  private launchSegment(seg: VodAudioSegmentTarget, gen: number): void {
    const abort = new AbortController();
    this.inFlight.set(seg.index, abort);

    void this.deps
      .processSegment(seg, abort.signal)
      .then((seeds) => {
        if (gen !== this.generation || abort.signal.aborted) return;
        this.completedIndices.add(seg.index);
        this.breaker.recordSuccess();
        if (this.trackId && seeds.length > 0) {
          this.deps.onSegmentSeeds(this.trackId, seeds, seg);
        }
        this.deps.onProgress?.(this.completedIndices.size, this.segments.length);
      })
      .catch((err) => {
        if (gen !== this.generation || abort.signal.aborted || isAbortError(err)) return;
        this.failedIndices.add(seg.index);
        this.breaker.recordFailure();
        this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), seg.index);
      })
      .finally(() => {
        if (this.inFlight.get(seg.index) === abort) {
          this.inFlight.delete(seg.index);
        }
        if (gen === this.generation) {
          this.schedule();
        }
      });
  }
}
