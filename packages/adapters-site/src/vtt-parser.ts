import type { LangCode } from '@omni-sub/protocol';
import type { ParsedCueSeed } from './types.js';

function parseTimestampMs(raw: string): number {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    return Math.round((m * 60 + s) * 1000);
  }
  return Math.round(Number(clean) * 1000) || 0;
}

function stripSubtitleMarkup(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

/**
 * Parses both WebVTT (.vtt) and SubRip (.srt) subtitle payloads into standardized cues.
 */
export function parseVttOrSrt(
  rawText: string,
  sourceLang: LangCode = 'auto',
  sourceType: 'L2_TRACK' | 'L2_SNIFF' = 'L2_TRACK'
): ParsedCueSeed[] {
  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues: ParsedCueSeed[] = [];
  let seq = 0;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    if (lines[0]!.startsWith('WEBVTT') || lines[0]!.startsWith('NOTE') || lines[0]!.startsWith('STYLE')) {
      continue;
    }

    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;

    const timingLine = lines[timingIdx]!;
    const match = timingLine.match(
      /(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}/
    );
    if (!match) continue;

    const [rawStart, rawEnd] = match[0].split('-->').map((s) => s.trim());
    if (!rawStart || !rawEnd) continue;

    const startMs = parseTimestampMs(rawStart);
    const endMs = parseTimestampMs(rawEnd);
    const payload = stripSubtitleMarkup(lines.slice(timingIdx + 1).join('\n'));
    if (!payload) continue;

    cues.push({
      id: `vtt-${++seq}-${startMs}`,
      startMs,
      endMs: Math.max(endMs, startMs + 500),
      sourceText: payload,
      sourceLang,
      sourceType
    });
  }

  return cues;
}

export interface CoalesceCueOptions {
  /** Max gap between adjacent micro-fragments to merge (ms). Default 380ms. */
  maxGapMs?: number;
  /** Max total duration of a merged cue (ms). Default 4800ms. */
  maxMergedDurationMs?: number;
  /** Max character length of a merged EN cue. Default 95. */
  maxEnChars?: number;
  /** Max character length of a merged CJK cue. Default 42. */
  maxCjkChars?: number;
  /** Whether to merge short adjacent micro-fragments (true for ASR, false for clip-only). */
  mergeFragments?: boolean;
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const SENTENCE_END_RE = /[.!?。！？…]["”'’)\]]*$/;

function isCjkHeavy(text: string): boolean {
  const cjkCount = (text.match(CJK_CHAR_RE) ?? []).length;
  return cjkCount > 0 && cjkCount / Math.max(1, text.length) >= 0.28;
}

function joinSegments(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  const lastIsCjk = /[\u3400-\u9fff\uf900-\ufaff]$/.test(left);
  const firstIsCjk = /^[\u3400-\u9fff\uf900-\ufaff]/.test(right);
  return lastIsCjk && firstIsCjk ? `${left}${right}` : `${left} ${right}`;
}

function isCleanPrefixExtension(prevText: string, nextText: string): boolean {
  const a = prevText.trim().toLowerCase();
  const b = nextText.trim().toLowerCase();
  if (a.length < 2 || b.length <= a.length) return false;
  if (!b.startsWith(a)) return false;
  const boundaryChar = b.charAt(a.length);
  return /[\s.,!?;:，。！？；：、\-]/.test(boundaryChar) || /[\u3400-\u9fff]/.test(boundaryChar);
}

/**
 * Normalizes noisy caption streams (especially YouTube `fmt=json3` auto-captions and rolling VTT):
 * 1. Deduplicates rolling-prefix updates (`"hello"` -> `"hello world"`).
 * 2. Coalesces rapid 1-3 word micro-fragments into coherent sentence-level cues (3x-5x fewer LLM calls).
 * 3. Clips overlapping `endMs` against the next cue's `startMs` so stale cues never flicker.
 */
export function coalesceFragmentedCues(
  rawCues: ParsedCueSeed[],
  opts: CoalesceCueOptions = {}
): ParsedCueSeed[] {
  if (rawCues.length <= 1) return rawCues.slice();

  const maxGapMs = opts.maxGapMs ?? 380;
  const maxMergedDurationMs = opts.maxMergedDurationMs ?? 4800;
  const maxEnChars = opts.maxEnChars ?? 95;
  const maxCjkChars = opts.maxCjkChars ?? 42;
  const mergeFragments = opts.mergeFragments ?? true;

  // Stable chronological sort
  const sorted = rawCues
    .map((cue, idx) => ({ cue, idx }))
    .sort((a, b) => a.cue.startMs - b.cue.startMs || a.idx - b.idx)
    .map((item) => item.cue);

  const merged: Array<{ cue: ParsedCueSeed; lastFragStartMs: number }> = [];

  for (const next of sorted) {
    const text = next.sourceText.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const normalizedNext: ParsedCueSeed = { ...next, sourceText: text };

    const top = merged[merged.length - 1];
    if (!top) {
      merged.push({ cue: normalizedNext, lastFragStartMs: normalizedNext.startMs });
      continue;
    }

    const prev = top.cue;
    const sameText = prev.sourceText.toLowerCase() === text.toLowerCase();
    if (sameText && normalizedNext.startMs <= prev.endMs + 400) {
      prev.endMs = Math.max(prev.endMs, normalizedNext.endMs);
      top.lastFragStartMs = normalizedNext.startMs;
      continue;
    }

    // Collapse rolling progressive caption updates within 1.8s window
    if (
      normalizedNext.startMs - top.lastFragStartMs <= 1800 &&
      isCleanPrefixExtension(prev.sourceText, text)
    ) {
      prev.sourceText = text;
      prev.endMs = Math.max(prev.endMs, normalizedNext.endMs);
      top.lastFragStartMs = normalizedNext.startMs;
      continue;
    }

    if (mergeFragments) {
      const cjk = isCjkHeavy(prev.sourceText) || isCjkHeavy(text);
      const maxChars = cjk ? maxCjkChars : maxEnChars;
      const shortLimit = cjk ? 14 : 36;
      const tinyNextLimit = cjk ? 7 : 20;

      const overlaps = normalizedNext.startMs < prev.endMs;
      const tightGap = normalizedNext.startMs - prev.endMs <= maxGapMs;
      const startDelta = normalizedNext.startMs - top.lastFragStartMs;
      const totalSpanMs = normalizedNext.startMs - prev.startMs;
      const candidateText = joinSegments(prev.sourceText, text);

      const looksFragmented =
        (overlaps && startDelta <= 1800) ||
        (tightGap && (prev.sourceText.length <= shortLimit || text.length <= tinyNextLimit));

      const canMerge =
        looksFragmented &&
        !SENTENCE_END_RE.test(prev.sourceText) &&
        startDelta <= 1800 &&
        totalSpanMs <= maxMergedDurationMs &&
        candidateText.length <= maxChars;

      if (canMerge) {
        prev.sourceText = candidateText;
        prev.endMs = Math.max(prev.endMs, normalizedNext.endMs);
        top.lastFragStartMs = normalizedNext.startMs;
        continue;
      }
    }

    merged.push({ cue: normalizedNext, lastFragStartMs: normalizedNext.startMs });
  }

  // Pass 2: clip overlapping endMs so cue N never ghosts across cue N+1
  const result = merged.map((entry) => entry.cue);
  for (let i = 0; i < result.length - 1; i++) {
    const cur = result[i]!;
    const nxt = result[i + 1]!;
    if (nxt.startMs > cur.startMs && cur.endMs > nxt.startMs) {
      cur.endMs = Math.max(cur.startMs + 400, nxt.startMs);
    }
  }

  return result;
}

/**
 * Parses YouTube timedtext JSON3 format (`fmt=json3`) for L1 zero-latency native captioning.
 * Automatically coalesces rolling/micro-fragmented auto-captions into clean sentence cues.
 */
export function parseYouTubeJson3(
  payload: { events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }> },
  sourceLang: LangCode = 'auto'
): ParsedCueSeed[] {
  const events = payload.events ?? [];
  const cues: ParsedCueSeed[] = [];
  let seq = 0;

  for (const ev of events) {
    if (typeof ev.tStartMs !== 'number' || !Array.isArray(ev.segs)) continue;
    const text = ev.segs
      .map((s) => s.utf8 ?? '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    const dur = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : 2500;
    cues.push({
      id: `yt-${++seq}-${ev.tStartMs}`,
      startMs: ev.tStartMs,
      endMs: ev.tStartMs + dur,
      sourceText: text,
      sourceLang,
      sourceType: 'L1_API'
    });
  }

  return coalesceFragmentedCues(cues);
}

/**
 * Parses Bilibili subtitle JSON format (`body: [{ from, to, content }]`) for L1 native captioning.
 */
export function parseBilibiliSubtitleJson(
  payload: { body?: Array<{ from?: number; to?: number; content?: string }> },
  sourceLang: LangCode = 'auto'
): ParsedCueSeed[] {
  const body = payload.body ?? [];
  const cues: ParsedCueSeed[] = [];
  let seq = 0;

  for (const item of body) {
    const text = (item.content ?? '').replace(/\s+/g, ' ').trim();
    if (!text || typeof item.from !== 'number') continue;
    const startMs = Math.round(item.from * 1000);
    const endMs =
      typeof item.to === 'number' && item.to > item.from
        ? Math.round(item.to * 1000)
        : startMs + 2500;
    cues.push({
      id: `bili-${++seq}-${startMs}`,
      startMs,
      endMs,
      sourceText: text,
      sourceLang,
      sourceType: 'L1_API'
    });
  }

  return cues;
}
