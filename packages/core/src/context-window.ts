import type { DomainHint, LangCode, PromptPresetId, TargetLang } from '@omni-sub/protocol';
import { DEFAULT_CUSTOM_PROMPT_TEMPLATE } from '@omni-sub/protocol';

export interface HistoryTurn {
  src: string;
  dst: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PromptBuildInput {
  preset: PromptPresetId;
  customTemplate?: string;
  sourceText: string;
  sourceLang: LangCode;
  targetLang: TargetLang;
  history: HistoryTurn[];
  glossary?: Record<string, string>;
  domainHint?: DomainHint;
}

export interface BuiltPromptPayload {
  messages: ChatMessage[];
  /** Hint for providers supporting Qwen3/reasoning toggle (e.g. oMLX/Ollama/vLLM) */
  disableThinking: boolean;
  /** Suggested max_tokens upper bound to stop small models from rambling */
  maxTokens: number;
}

export function getFullLanguageName(lang: LangCode | TargetLang): string {
  switch (lang) {
    case 'zh':
      return 'Simplified Chinese';
    case 'en':
      return 'English';
    case 'mixed':
      return 'Chinese-English mixed speech';
    default:
      return 'the original language';
  }
}

export function getChineseLanguageName(lang: LangCode | TargetLang): string {
  switch (lang) {
    case 'zh':
      return '简体中文';
    case 'en':
      return '英文';
    case 'mixed':
      return '中英混杂口语';
    default:
      return '原文';
  }
}

/**
 * Filter glossary entries down to terms relevant to the current utterance to keep
 * prompt token counts minimal while preserving terminology accuracy.
 */
export function selectRelevantGlossary(
  sourceText: string,
  glossary?: Record<string, string>,
  maxEntries = 12
): Array<[string, string]> {
  if (!glossary) return [];
  const lower = sourceText.toLowerCase();
  const matched: Array<[string, string]> = [];
  for (const [term, translation] of Object.entries(glossary)) {
    if (!term.trim() || !translation.trim()) continue;
    if (lower.includes(term.toLowerCase())) {
      matched.push([term, translation]);
      if (matched.length >= maxEntries) break;
    }
  }
  return matched;
}

export function estimateMaxTokens(sourceText: string): number {
  const approxTokens = Math.max(12, Math.ceil(sourceText.length * 0.75));
  return Math.min(512, Math.ceil(approxTokens * 2.5) + 32);
}

/**
 * Build model-aware prompt payloads.
 * - For `hy-mt3`: uses Tencent's official concise user-only prompt format (no system prompt),
 *   with native terminology & context clauses.
 * - For `translategemma`: concise direct MT instruction.
 * - For `qwen-no-think`: fixed system prefix (maximizes oMLX SSD/RAM KV prefix cache hits!)
 *   + explicit `disableThinking: true`.
 */
export function buildPromptPayload(input: PromptBuildInput): BuiltPromptPayload {
  const targetEn = getFullLanguageName(input.targetLang);
  const targetZh = getChineseLanguageName(input.targetLang);
  const matchedGlossary = selectRelevantGlossary(input.sourceText, input.glossary);
  const recentHistory = input.history.slice(-4);
  const maxTokens = estimateMaxTokens(input.sourceText);

  if (input.preset === 'hy-mt3') {
    // Hy-MT3 operates without a default system prompt.
    // Place the static instruction prefix FIRST so oMLX's RAM/SSD tiered KV prefix cache
    // hits across every consecutive subtitle cue instead of invalidating at token #1!
    const useZhPrompt = input.targetLang === 'zh' || input.sourceLang === 'zh' || input.sourceLang === 'mixed';
    const parts: string[] = [
      useZhPrompt
        ? `将以下视频字幕文本翻译为自然流畅的${targetZh}，注意只需要输出翻译后的结果，不要额外解释。`
        : `Translate the following video subtitle text into natural ${targetEn}. Note that you should only output the translated result without any additional explanation.`
    ];

    if (matchedGlossary.length > 0) {
      if (useZhPrompt) {
        const lines = matchedGlossary.map(([k, v]) => `${k} 翻译成 ${v}`).join('；');
        parts.push(`参考下面的翻译：${lines}。`);
      } else {
        const lines = matchedGlossary.map(([k, v]) => `${k} -> ${v}`).join('; ');
        parts.push(`Use the following terminology: ${lines}.`);
      }
    }

    if (recentHistory.length > 0) {
      const ctxLines = recentHistory
        .map((turn) => `${turn.src} => ${turn.dst}`)
        .join('\n');
      if (useZhPrompt) {
        parts.push(`前文语境参考（无需翻译）：\n${ctxLines}`);
      } else {
        parts.push(`Previous subtitle context (do not translate):\n${ctxLines}`);
      }
    }

    parts.push(useZhPrompt ? `待翻译字幕：\n${input.sourceText}` : `Subtitle:\n${input.sourceText}`);

    return {
      messages: [{ role: 'user', content: parts.join('\n\n') }],
      disableThinking: true,
      maxTokens
    };
  }

  if (input.preset === 'translategemma') {
    const parts: string[] = [
      `Translate the following video subtitle into natural, idiomatic ${targetEn}. Output ONLY the translated subtitle.`
    ];
    if (matchedGlossary.length > 0) {
      parts.push(`Glossary: ${matchedGlossary.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    if (recentHistory.length > 0) {
      parts.push(
        `Context (do not repeat):\n${recentHistory.map((h) => `- ${h.src} -> ${h.dst}`).join('\n')}`
      );
    }
    parts.push(`Source:\n${input.sourceText}`);

    return {
      messages: [{ role: 'user', content: parts.join('\n\n') }],
      disableThinking: true,
      maxTokens
    };
  }

  if (input.preset === 'qwen-no-think') {
    // Fixed system prompt maximizes oMLX tiered KV prefix cache reuse across every line!
    const domainNote =
      input.domainHint === 'gaming' || input.domainHint === 'livestream'
        ? 'The video is a fast-paced livestream/gaming broadcast; translate slang, idioms, and gaming terms naturally.'
        : input.domainHint === 'tech'
          ? 'The video is a technical talk; preserve well-known programming/AI terms or use standard Chinese equivalents.'
          : 'Translate spoken video subtitles concisely and naturally.';

    const systemContent = [
      `You are a professional real-time bilingual video subtitle translator targeting ${targetEn}.`,
      domainNote,
      'Rules: Output ONLY the final translated line. No quotes, no notes, no explanations, no markdown.'
    ].join(' ');

    const userParts: string[] = [];
    if (matchedGlossary.length > 0) {
      userParts.push(`Terms: ${matchedGlossary.map(([k, v]) => `${k} => ${v}`).join('; ')}`);
    }
    if (recentHistory.length > 0) {
      userParts.push(
        `Recent context:\n${recentHistory.map((h) => `${h.src} | ${h.dst}`).join('\n')}`
      );
    }
    userParts.push(`Translate:\n${input.sourceText}`);

    return {
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: userParts.join('\n\n') }
      ],
      disableThinking: true,
      maxTokens
    };
  }

  // Custom user template
  const tpl = input.customTemplate?.trim() || DEFAULT_CUSTOM_PROMPT_TEMPLATE;
  const glossaryBlock =
    matchedGlossary.length > 0
      ? `Glossary: ${matchedGlossary.map(([k, v]) => `${k} => ${v}`).join('; ')}`
      : '';
  const contextBlock =
    recentHistory.length > 0
      ? `Context:\n${recentHistory.map((h) => `${h.src} => ${h.dst}`).join('\n')}`
      : '';

  const rendered = tpl
    .replaceAll('{{target_lang_name}}', targetEn)
    .replaceAll('{{target_lang_zh}}', targetZh)
    .replaceAll('{{source_lang_name}}', getFullLanguageName(input.sourceLang))
    .replaceAll('{{glossary_block}}', glossaryBlock)
    .replaceAll('{{context_block}}', contextBlock)
    .replaceAll('{{source_text}}', input.sourceText)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    messages: [{ role: 'user', content: rendered }],
    disableThinking: true,
    maxTokens
  };
}

/**
 * Maintains rolling subtitle context per active tab/session.
 */
export class ContextWindowManager {
  private readonly turns: HistoryTurn[] = [];

  constructor(private maxSize = 4) {}

  setMaxSize(size: number): void {
    this.maxSize = Math.max(0, Math.min(12, size));
    while (this.turns.length > this.maxSize) {
      this.turns.shift();
    }
  }

  push(src: string, dst: string): void {
    const cleanSrc = src.trim();
    const cleanDst = dst.trim();
    if (!cleanSrc || !cleanDst) return;
    this.turns.push({ src: cleanSrc, dst: cleanDst });
    while (this.turns.length > this.maxSize) {
      this.turns.shift();
    }
  }

  getHistory(): HistoryTurn[] {
    return this.turns.slice();
  }

  clear(): void {
    this.turns.length = 0;
  }
}
