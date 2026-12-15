const HALLUCINATION_EXACT = new Set([
  'thank you.',
  'thank you',
  'thanks for watching.',
  'thanks for watching!',
  'thanks for watching',
  'thank you for watching.',
  'thank you for watching!',
  'thank you for watching',
  'please subscribe.',
  'please subscribe',
  'subtitles by',
  'captions by',
  'amara.org',
  'you',
  'mbc',
  'bye.',
  '谢谢观看',
  '感谢观看',
  '感谢收看',
  '请订阅',
  '字幕由',
  '点赞订阅'
]);

const HALLUCINATION_PATTERNS = [
  /^[\s\p{P}\p{S}\d]+$/u,
  /^(?:thank(?:s|\s+you)\s+for\s+watching[.!\s]*)+$/i,
  /^(?:please\s+(?:like\s+and\s+)?subscribe[.!\s]*)+$/i,
  /^(?:字幕由.+提供|由.+制作字幕|请不吝点赞|订阅频道)/,
  /^\[(?:music|applause|laughter|silence|音乐|掌声|笑声)\]$/i,
  /^♪[\s♪]*$/
];

/**
 * Detects common Whisper / local ASR silence hallucinations and repetition loops.
 */
export function isHallucination(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  if (HALLUCINATION_EXACT.has(lower)) return true;

  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  // Detect degenerate word repetition loops (e.g., "you you you you you")
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length >= 4) {
    const unique = new Set(words);
    if (unique.size === 1) return true;
  }

  // Detect repeated single CJK character loops (e.g., "啊啊啊啊啊啊")
  if (/^(.)\1{5,}$/u.test(trimmed.replace(/\s+/g, ''))) {
    return true;
  }

  return false;
}

/**
 * Cleans model translation output: removes leaked <think> tags, chatty prefixes, and stray quotes.
 */
export function cleanTranslatedOutput(raw: string): string {
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
  // Handle unclosed <think> during streaming deltas
  const unclosedThinkIdx = out.search(/<think>/i);
  if (unclosedThinkIdx !== -1) {
    out = out.slice(0, unclosedThinkIdx);
  }

  out = out.trim();
  out = out.replace(/^(?:translation|translated(?:\s+text)?|译文|翻译(?:结果)?)\s*[:：]\s*/i, '');

  // Strip symmetrical wrapping quotes if the entire output was wrapped
  if (
    (out.startsWith('"') && out.endsWith('"') && out.length >= 2) ||
    (out.startsWith('“') && out.endsWith('”') && out.length >= 2)
  ) {
    out = out.slice(1, -1).trim();
  }

  return out.replace(/\s*\n+\s*/g, ' ').trim();
}

/**
 * Anti-flicker stabilizer for streaming interim ASR drafts.
 * Suppresses redundant updates or tiny transient shrinkages.
 */
export class DraftStabilizer {
  private lastCueId: string | null = null;
  private lastText = '';
  private lastEmitAt = 0;

  constructor(private readonly minIntervalMs = 120) {}

  shouldEmit(cueId: string, nextText: string, now = Date.now()): boolean {
    const clean = nextText.trim();
    if (!clean) return false;

    if (cueId !== this.lastCueId) {
      this.lastCueId = cueId;
      this.lastText = clean;
      this.lastEmitAt = now;
      return true;
    }

    if (clean === this.lastText) return false;

    // Avoid jarring flicker if text momentarily shrinks by 1-2 chars during decoding
    if (
      clean.length < this.lastText.length &&
      this.lastText.startsWith(clean) &&
      this.lastText.length - clean.length <= 2
    ) {
      return false;
    }

    if (now - this.lastEmitAt < this.minIntervalMs) {
      return false;
    }

    this.lastText = clean;
    this.lastEmitAt = now;
    return true;
  }

  reset(): void {
    this.lastCueId = null;
    this.lastText = '';
    this.lastEmitAt = 0;
  }
}
