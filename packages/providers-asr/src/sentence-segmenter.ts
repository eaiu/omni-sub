/**
 * Real-time sentence & clause segmentation utilities for live ASR streams.
 * Prevents unbounded wall-of-text INTERIM cues on fast non-stop speech (e.g. Kick/Twitch streams)
 * while keeping short interjections merged into readable 1-2 line bilingual subtitles.
 */

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'vs',
  'etc',
  'st',
  'no',
  'fig',
  'e.g',
  'i.e'
]);

const SENTENCE_END_CHARS = new Set(['.', '!', '?', '。', '！', '？']);
const SOFT_BREAK_CHARS = new Set([',', ';', ':', '，', '；', '：', '、', '—', '–']);

/**
 * Strips raw ASR control tokens (e.g., `<|en|>`, `language English<asr_text>`) without altering speech.
 */
export function cleanAsrText(raw: string): string {
  return raw
    .replace(/^language\s+[a-zA-Z_-]+\s*<asr_text>\s*/i, '')
    .replace(/<\|[^|<>]{1,24}\|>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCjkDominant(text: string): boolean {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf)
    ) {
      cjk++;
    } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      latin++;
    }
  }
  return cjk > 0 && cjk * 2 >= latin;
}

function isSentenceBoundary(text: string, idx: number): boolean {
  const ch = text[idx]!;
  if (!SENTENCE_END_CHARS.has(ch)) return false;

  // CJK sentence-ending punctuation is always a real boundary
  if (ch === '。' || ch === '！' || ch === '？') return true;

  // Check if followed by end-of-string, whitespace, or closing quote/paren
  const next = text[idx + 1];
  if (next !== undefined && !/[\s"'”’)\]]/.test(next)) {
    // Reject decimals (3.5), version numbers (v0.2), URLs (example.com)
    return false;
  }

  // For '.', avoid splitting on common abbreviations ("Mr.", "Dr.", "U.S.")
  if (ch === '.') {
    const before = text.slice(Math.max(0, idx - 12), idx);
    const wordMatch = /([A-Za-z.]+)$/.exec(before);
    if (wordMatch) {
      const token = wordMatch[1]!.toLowerCase();
      if (ABBREVIATIONS.has(token)) return false;
      // Single-letter initials like "U.S." or "A."
      if (/^[a-z](?:\.[a-z])*$/.test(token) && token.length <= 3) return false;
    }
  }

  return true;
}

export interface IncrementalSplitResult {
  /** Completed, subtitle-sized sentences ready to emit via onFinal() */
  committed: string[];
  /** Remaining in-progress tail to keep as interim partial */
  remainder: string;
}

export interface SegmenterOptions {
  /** Minimum length before committing a lone punctuated sentence (avoids 1-word flicker) */
  minCommitChars?: number;
  /** Maximum length before forcing a clean clause/word split even without punctuation */
  maxClauseChars?: number;
}

/**
 * Extracts completed sentences from a live streaming ASR buffer while holding back
 * short trailing fragments or unfinished clauses as `remainder`.
 */
export function extractCompletedSentences(
  rawText: string,
  options: SegmenterOptions = {}
): IncrementalSplitResult {
  const text = cleanAsrText(rawText);
  if (!text) return { committed: [], remainder: '' };

  const cjk = isCjkDominant(text);
  const minCommitChars = options.minCommitChars ?? (cjk ? 8 : 20);
  const maxClauseChars = options.maxClauseChars ?? (cjk ? 42 : 115);

  // 1. Find all atomic sentence units ending with strong punctuation
  const sentences: string[] = [];
  let segStart = 0;
  for (let i = 0; i < text.length; i++) {
    if (!isSentenceBoundary(text, i)) continue;
    // Consume consecutive punctuation (e.g. "?!", "...") and closing quotes
    let end = i + 1;
    while (end < text.length && /[.!?。！？"'”’)\]]/.test(text[end]!)) {
      end++;
    }
    const piece = text.slice(segStart, end).trim();
    if (piece) sentences.push(piece);
    segStart = end;
    i = end - 1;
  }

  let remainder = text.slice(segStart).trim();
  const committed: string[] = [];

  // 2. Group atomic sentences into natural 1-2 line subtitle segments
  let acc = '';
  for (const s of sentences) {
    const candidate = acc ? `${acc} ${s}` : s;
    if (candidate.length >= minCommitChars) {
      if (acc && candidate.length > maxClauseChars) {
        committed.push(acc);
        acc = s;
      } else {
        committed.push(candidate);
        acc = '';
      }
    } else {
      acc = candidate;
    }
  }

  // If a short punctuated sentence is still buffered in `acc`, either commit it when
  // new words are already arriving in `remainder`, or keep it attached to `remainder`.
  if (acc) {
    if (remainder.length >= (cjk ? 4 : 12)) {
      committed.push(acc);
    } else {
      remainder = remainder ? `${acc} ${remainder}` : acc;
    }
  }

  // 3. Soft-split overly long unpunctuated streaming tail at a comma or word boundary
  while (remainder.length > maxClauseChars) {
    const splitAt = findSoftSplitIndex(remainder, maxClauseChars, cjk);
    const head = remainder.slice(0, splitAt).trim();
    const tail = remainder.slice(splitAt).trim();
    if (!head || !tail) break;
    committed.push(head);
    remainder = tail;
  }

  return { committed, remainder };
}

/**
 * Splits a completed transcript (e.g., from a 3.5s HTTP VAD chunk) into clean subtitle segments.
 * Unlike incremental mode, flushes all trailing text so nothing is held back.
 */
export function splitBatchIntoSubtitleSegments(
  rawText: string,
  options: SegmenterOptions = {}
): string[] {
  const text = cleanAsrText(rawText);
  if (!text) return [];

  const { committed, remainder } = extractCompletedSentences(text, options);
  if (!remainder) return committed;

  const cjk = isCjkDominant(text);
  const maxClauseChars = options.maxClauseChars ?? (cjk ? 42 : 115);

  // Merge a tiny leftover fragment onto the last committed segment when it fits cleanly
  if (committed.length > 0 && remainder.length < (cjk ? 6 : 16)) {
    const last = committed[committed.length - 1]!;
    if (last.length + remainder.length + 1 <= maxClauseChars + 20) {
      committed[committed.length - 1] = `${last} ${remainder}`;
      return committed;
    }
  }

  committed.push(remainder);
  return committed;
}

function findSoftSplitIndex(text: string, maxLen: number, cjk: boolean): number {
  const minPos = Math.floor(maxLen * 0.45);
  const searchEnd = Math.min(text.length - 1, maxLen);

  // Prefer soft clause punctuation (comma, semicolon, em-dash)
  for (let i = searchEnd; i >= minPos; i--) {
    if (SOFT_BREAK_CHARS.has(text[i]!)) {
      return i + 1;
    }
  }

  // Fallback for English/Latin: split on whitespace
  if (!cjk) {
    for (let i = searchEnd; i >= minPos; i--) {
      if (text[i] === ' ') {
        return i;
      }
    }
  }

  return searchEnd;
}

function normalizeToken(token: string): string {
  return token.toLowerCase().replace(/^[^a-z0-9\u3400-\u9fff]+|[^a-z0-9\u3400-\u9fff]+$/gi, '');
}

/**
 * Removes repeated boundary words/characters caused by acoustic overlap between
 * consecutive hard-cut VAD audio chunks.
 * Example: prev="we need to rotate top left.", next="rotate top left right now" -> "right now".
 */
export function deduplicateBoundaryOverlap(prevRaw: string, nextRaw: string): string {
  const prev = cleanAsrText(prevRaw);
  const next = cleanAsrText(nextRaw);
  if (!prev || !next) return next;

  // CJK character-level suffix/prefix overlap (2..10 chars)
  if (isCjkDominant(prev) && isCjkDominant(next)) {
    const prevCompact = prev.replace(/[，。！？、；：\s,.!?;:]+$/g, '');
    const maxOverlap = Math.min(10, prevCompact.length, next.length);
    for (let len = maxOverlap; len >= 2; len--) {
      const suffix = prevCompact.slice(prevCompact.length - len);
      if (next.startsWith(suffix)) {
        return next.slice(len).replace(/^[，。！？、；：\s]+/, '').trim();
      }
    }
    return next;
  }

  // Word-level suffix/prefix overlap (1..6 words)
  const prevWords = prev.split(/\s+/).filter(Boolean);
  const nextWords = next.split(/\s+/).filter(Boolean);
  const maxWords = Math.min(6, prevWords.length, nextWords.length);

  for (let overlap = maxWords; overlap >= 1; overlap--) {
    let matched = true;
    for (let i = 0; i < overlap; i++) {
      const a = normalizeToken(prevWords[prevWords.length - overlap + i]!);
      const b = normalizeToken(nextWords[i]!);
      if (!a || a !== b) {
        matched = false;
        break;
      }
    }
    if (matched) {
      // Avoid stripping a lone tiny stopword ("a", "I", "to") unless 2+ words overlap
      if (overlap === 1) {
        const single = normalizeToken(nextWords[0]!);
        if (single.length <= 2) continue;
      }
      return nextWords.slice(overlap).join(' ').trim();
    }
  }

  return next;
}
