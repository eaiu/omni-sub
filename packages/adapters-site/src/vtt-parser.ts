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

/**
 * Parses YouTube timedtext JSON3 format (`fmt=json3`) for L1 zero-latency native captioning.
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

  return cues;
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
