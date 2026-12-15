import type { SubtitleCue } from '@omni-sub/protocol';

/**
 * Stores cues sorted by `startMs` with monotonic revision guards, O(log N) lookup
 * for `requestVideoFrameCallback`, LRU text translation cache, and SRT/Markdown export.
 */
export class TimelineStore {
  private cuesById = new Map<string, SubtitleCue>();
  private sortedCues: SubtitleCue[] = [];
  private textCache = new Map<string, string>();
  private readonly maxCues: number;
  private readonly maxCacheEntries: number;

  constructor(maxCues = 3000, maxCacheEntries = 2000) {
    this.maxCues = maxCues;
    this.maxCacheEntries = maxCacheEntries;
  }

  /**
   * Upserts a cue only if its revision is >= the currently stored revision for the same ID.
   * Returns true if the store was updated.
   */
  upsert(cue: SubtitleCue): boolean {
    const existing = this.cuesById.get(cue.id);
    if (existing && cue.revision < existing.revision) {
      return false;
    }
    this.cuesById.set(cue.id, cue);

    if (existing) {
      const idx = this.sortedCues.findIndex((c) => c.id === cue.id);
      if (idx !== -1) {
        if (existing.startMs === cue.startMs) {
          this.sortedCues[idx] = cue;
          return true;
        }
        this.sortedCues.splice(idx, 1);
      }
    }

    // Binary insert by startMs
    let lo = 0;
    let hi = this.sortedCues.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sortedCues[mid]!.startMs <= cue.startMs) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.sortedCues.splice(lo, 0, cue);

    // Evict oldest cues if over capacity
    while (this.sortedCues.length > this.maxCues) {
      const removed = this.sortedCues.shift();
      if (removed) this.cuesById.delete(removed.id);
    }

    return true;
  }

  getById(id: string): SubtitleCue | undefined {
    return this.cuesById.get(id);
  }

  getAll(): SubtitleCue[] {
    return this.sortedCues.slice();
  }

  getLatest(): SubtitleCue | undefined {
    return this.sortedCues[this.sortedCues.length - 1];
  }

  size(): number {
    return this.sortedCues.length;
  }

  /**
   * O(log N) lookup of the active cue at a given video timestamp (ms).
   * Used by `requestVideoFrameCallback()` for VOD replay & L1/L2 timeline sync.
   */
  findActiveCueAt(timeMs: number, defaultDurationMs = 5000): SubtitleCue | undefined {
    const cues = this.sortedCues;
    if (cues.length === 0) return undefined;

    let lo = 0;
    let hi = cues.length - 1;
    let candidateIdx = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cue = cues[mid]!;
      if (cue.startMs <= timeMs) {
        candidateIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (candidateIdx === -1) return undefined;

    // Walk slightly backwards if overlapping cues exist
    for (let i = candidateIdx; i >= Math.max(0, candidateIdx - 3); i--) {
      const cue = cues[i]!;
      const endMs = cue.endMs ?? cue.startMs + defaultDurationMs;
      if (timeMs >= cue.startMs && timeMs <= endMs) {
        return cue;
      }
    }

    return undefined;
  }

  getCachedTranslation(cacheKey: string): string | undefined {
    const hit = this.textCache.get(cacheKey);
    if (hit !== undefined) {
      // Refresh LRU position
      this.textCache.delete(cacheKey);
      this.textCache.set(cacheKey, hit);
    }
    return hit;
  }

  setCachedTranslation(cacheKey: string, translation: string): void {
    if (this.textCache.has(cacheKey)) {
      this.textCache.delete(cacheKey);
    }
    this.textCache.set(cacheKey, translation);
    if (this.textCache.size > this.maxCacheEntries) {
      const oldestKey = this.textCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.textCache.delete(oldestKey);
      }
    }
  }

  clear(): void {
    this.cuesById.clear();
    this.sortedCues = [];
  }

  clearAll(): void {
    this.clear();
    this.textCache.clear();
  }

  exportToSrt(): string {
    const finalCues = this.sortedCues.filter((c) => c.sourceText.trim().length > 0);
    return finalCues
      .map((cue, index) => {
        const start = formatSrtTime(cue.startMs);
        const end = formatSrtTime(cue.endMs ?? cue.startMs + 3500);
        const lines = [cue.sourceText.trim()];
        if (cue.translatedText?.trim()) {
          lines.push(cue.translatedText.trim());
        }
        return `${index + 1}\n${start} --> ${end}\n${lines.join('\n')}`;
      })
      .join('\n\n');
  }

  exportToMarkdown(title = 'OmniSub Bilingual Transcript'): string {
    const lines = [`# ${title}`, ''];
    for (const cue of this.sortedCues) {
      const ts = formatClockTime(cue.startMs);
      lines.push(`- **[${ts}]** ${cue.sourceText.trim()}`);
      if (cue.translatedText?.trim()) {
        lines.push(`  - ${cue.translatedText.trim()}`);
      }
    }
    return lines.join('\n');
  }
}

export function formatSrtTime(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)},${String(millis).padStart(3, '0')}`;
}

export function formatClockTime(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  return hours > 0 ? `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}` : `${pad2(mins)}:${pad2(secs)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
