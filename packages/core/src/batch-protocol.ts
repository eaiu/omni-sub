import type { DomainHint, LangCode, PromptPresetId, TargetLang } from '@omni-sub/protocol';
import {
  getChineseLanguageName,
  getFullLanguageName,
  selectRelevantGlossary,
  type BuiltPromptPayload,
  type HistoryTurn
} from './context-window.js';
import { cleanTranslatedOutput } from './postprocess.js';

export interface PackedBatchItem {
  /** 1-based line number used in the LLM prompt */
  index: number;
  id: string;
  text: string;
}

export interface PackedBatchPromptInput {
  preset: PromptPresetId;
  items: PackedBatchItem[];
  sourceLang: LangCode;
  targetLang: TargetLang;
  history: HistoryTurn[];
  glossary?: Record<string, string>;
  domainHint?: DomainHint;
}

/**
 * Builds a KV-cache-friendly packed batch prompt translating N consecutive subtitle cues
 * in a single LLM request (reducing HTTP round-trips and prefill compute by 4x-8x while
 * preserving full cross-sentence context).
 *
 * Notice the static instruction prefix is placed FIRST so oMLX's RAM+SSD tiered Prefix KV Cache
 * hits across consecutive batches!
 */
export function buildPackedBatchPrompt(input: PackedBatchPromptInput): BuiltPromptPayload {
  const targetEn = getFullLanguageName(input.targetLang);
  const targetZh = getChineseLanguageName(input.targetLang);
  const combinedSource = input.items.map((i) => i.text).join('\n');
  const matchedGlossary = selectRelevantGlossary(combinedSource, input.glossary, 16);
  const recentHistory = input.history.slice(-3);

  const approxInputChars = combinedSource.length;
  const maxTokens = Math.min(2048, Math.max(128, Math.ceil(approxInputChars * 2.2) + input.items.length * 16));

  const numberedLines = input.items
    .map((item) => `[${item.index}] ${item.text.replace(/\s*\n+\s*/g, ' ').trim()}`)
    .join('\n');

  if (input.preset === 'hy-mt3') {
    const useZhPrompt =
      input.targetLang === 'zh' || input.sourceLang === 'zh' || input.sourceLang === 'mixed';
    // Static instruction prefix FIRST -> maximizes oMLX Prefix KV Cache reuse!
    const parts: string[] = [
      useZhPrompt
        ? `你是专业视频双语字幕翻译。请逐行将下面带编号的字幕翻译为自然流畅的${targetZh}。严格保持每行开头的 [编号] 一一对应，不要合并行、不要省略行、不要输出任何解释。`
        : `You are a professional video subtitle translator. Translate each numbered subtitle line below into natural ${targetEn}. Strictly keep the exact [number] prefix on every line, one line per item, with no explanations.`
    ];

    if (matchedGlossary.length > 0) {
      parts.push(
        useZhPrompt
          ? `术语参考：${matchedGlossary.map(([k, v]) => `${k} -> ${v}`).join('；')}。`
          : `Terminology: ${matchedGlossary.map(([k, v]) => `${k} -> ${v}`).join('; ')}.`
      );
    }

    if (recentHistory.length > 0) {
      const ctxLines = recentHistory.map((h) => `${h.src} => ${h.dst}`).join('\n');
      parts.push(
        useZhPrompt
          ? `前文语境（无需翻译）：\n${ctxLines}`
          : `Previous context (do not translate):\n${ctxLines}`
      );
    }

    parts.push(numberedLines);

    return {
      messages: [{ role: 'user', content: parts.join('\n\n') }],
      disableThinking: true,
      maxTokens
    };
  }

  // qwen-no-think / translategemma / custom: static system message locks prefix KV cache
  const domainNote =
    input.domainHint === 'gaming' || input.domainHint === 'livestream'
      ? 'This is a fast-paced gaming/livestream video; translate slang and idioms naturally.'
      : input.domainHint === 'tech'
        ? 'This is a technical lecture; keep standard programming/AI terminology accurate.'
        : 'Translate spoken video subtitles concisely and naturally.';

  const systemContent = [
    `You are a high-speed video subtitle batch translator targeting ${targetEn}.`,
    domainNote,
    'Rules: Input lines are numbered [1], [2], etc. Output ONLY the translated lines with the EXACT same [n] prefixes, one per line. Never merge, skip, or explain.'
  ].join(' ');

  const userParts: string[] = [];
  if (matchedGlossary.length > 0) {
    userParts.push(`Terms: ${matchedGlossary.map(([k, v]) => `${k} => ${v}`).join('; ')}`);
  }
  if (recentHistory.length > 0) {
    userParts.push(`Context:\n${recentHistory.map((h) => `${h.src} | ${h.dst}`).join('\n')}`);
  }
  userParts.push(numberedLines);

  if (input.preset === 'translategemma') {
    return {
      messages: [{ role: 'user', content: `${systemContent}\n\n${userParts.join('\n\n')}` }],
      disableThinking: true,
      maxTokens
    };
  }

  return {
    messages: [
      { role: 'system', content: systemContent },
      { role: 'user', content: userParts.join('\n\n') }
    ],
    disableThinking: true,
    maxTokens
  };
}

const NUMBERED_LINE_REGEX = /^\s*(?:\[(\d+)\]|(\d+)\s*[.)：:])\s*(.+)$/;

function stripThinkingBlocks(raw: string): string {
  let out = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const openIdx = out.search(/<think>/i);
  if (openIdx !== -1) {
    out = out.slice(0, openIdx);
  }
  return out;
}

export interface ParsedBatchResult {
  matched: Map<number, string>;
  missingIndices: number[];
}

/**
 * Streaming line-by-line parser for packed batch SSE responses.
 * Emits each completed numbered cue as soon as its newline arrives so cue #1 appears
 * on-screen in ~250ms while cues #2..#6 finish decoding in the same request!
 */
export class IncrementalBatchLineParser {
  private readonly expectedSet: Set<number>;
  private readonly emitted = new Map<number, string>();

  constructor(expectedIndices: number[]) {
    this.expectedSet = new Set(expectedIndices);
  }

  /**
   * Feeds the latest accumulated raw LLM text and returns any newly completed `(index, translation)` pairs.
   */
  feed(accumulatedRaw: string): Array<{ index: number; text: string }> {
    const cleanedStream = stripThinkingBlocks(accumulatedRaw);
    const lines = cleanedStream.split(/\r?\n/);
    // Keep the final line buffered until newline or finalize() so we never emit half-written tokens
    const completedLines = lines.slice(0, -1);
    const newlyCompleted: Array<{ index: number; text: string }> = [];

    for (const line of completedLines) {
      const parsed = parseSingleNumberedLine(line);
      if (!parsed) continue;
      if (!this.expectedSet.has(parsed.index) || this.emitted.has(parsed.index)) continue;
      this.emitted.set(parsed.index, parsed.text);
      newlyCompleted.push(parsed);
    }

    return newlyCompleted;
  }

  /**
   * Finalizes parsing on stream completion, flushing the last line and reporting any missing indices
   * for automatic single-cue repair.
   */
  finalize(finalRaw: string): ParsedBatchResult {
    const cleanedStream = stripThinkingBlocks(finalRaw);
    const lines = cleanedStream.split(/\r?\n/);

    for (const line of lines) {
      const parsed = parseSingleNumberedLine(line);
      if (!parsed) continue;
      if (!this.expectedSet.has(parsed.index) || this.emitted.has(parsed.index)) continue;
      this.emitted.set(parsed.index, parsed.text);
    }

    const missingIndices: number[] = [];
    for (const idx of this.expectedSet) {
      if (!this.emitted.has(idx)) {
        missingIndices.push(idx);
      }
    }

    return {
      matched: new Map(this.emitted),
      missingIndices
    };
  }
}

function parseSingleNumberedLine(line: string): { index: number; text: string } | null {
  const m = NUMBERED_LINE_REGEX.exec(line.trim());
  if (!m) return null;
  const idx = Number(m[1] ?? m[2]);
  if (!Number.isInteger(idx) || idx <= 0) return null;
  const text = cleanTranslatedOutput(m[3] ?? '');
  if (!text) return null;
  return { index: idx, text };
}
