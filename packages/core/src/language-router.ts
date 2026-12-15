import type { BilingualPolicy, LangCode, TargetLang } from '@omni-sub/protocol';

const CJK_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g;
const LATIN_REGEX = /[A-Za-z]/g;

export type ExternalLanguageDetector = (text: string) => Promise<LangCode | null>;

/**
 * Fast, deterministic script-level detector for EN / ZH / Mixed code-switching.
 * Works synchronously with zero external dependencies; can be augmented by Chrome LanguageDetector API.
 */
export function detectScriptLanguage(text: string): LangCode {
  const trimmed = text.trim();
  if (!trimmed) return 'auto';

  const cjkCount = (trimmed.match(CJK_REGEX) ?? []).length;
  const latinCount = (trimmed.match(LATIN_REGEX) ?? []).length;

  // Approximate semantic weight: 1 CJK char ~ 3.5 Latin letters
  const cjkWeight = cjkCount * 3.5;
  const totalWeight = cjkWeight + latinCount;

  if (totalWeight === 0) return 'auto';

  const cjkShare = cjkWeight / totalWeight;
  if (cjkCount >= 2 && latinCount >= 4 && cjkShare >= 0.18 && cjkShare <= 0.85) {
    return 'mixed';
  }
  if (cjkShare >= 0.5) return 'zh';
  return 'en';
}

export interface TranslationDirection {
  sourceLang: LangCode;
  targetLang: TargetLang;
  shouldTranslate: boolean;
}

/**
 * Stateful language router with hysteresis so short interjections ("OK", "Yeah", "嗯")
 * do not cause jittery language flips mid-conversation.
 */
export class LanguageRouter {
  private dominantLang: 'en' | 'zh' = 'en';
  private pendingFlipLang: 'en' | 'zh' | null = null;
  private pendingFlipCount = 0;

  constructor(private readonly externalDetector?: ExternalLanguageDetector) {}

  reset(): void {
    this.dominantLang = 'en';
    this.pendingFlipLang = null;
    this.pendingFlipCount = 0;
  }

  getDominantLang(): 'en' | 'zh' {
    return this.dominantLang;
  }

  async resolve(
    text: string,
    policy: BilingualPolicy,
    hintedLang: LangCode = 'auto'
  ): Promise<TranslationDirection> {
    let detected = detectScriptLanguage(text);

    if (detected === 'auto' && hintedLang !== 'auto') {
      detected = hintedLang;
    }

    if (detected === 'auto' && this.externalDetector) {
      try {
        const ext = await this.externalDetector(text);
        if (ext && ext !== 'auto') detected = ext;
      } catch {
        // Gracefully ignore detector errors and fall back to dominant session language
      }
    }

    // Apply hysteresis for short utterances (< 16 meaningful chars)
    const strippedLen = text.replace(/[\s\p{P}]/gu, '').length;
    if (detected === 'en' || detected === 'zh') {
      if (detected === this.dominantLang) {
        this.pendingFlipLang = null;
        this.pendingFlipCount = 0;
      } else if (strippedLen >= 16) {
        this.dominantLang = detected;
        this.pendingFlipLang = null;
        this.pendingFlipCount = 0;
      } else {
        if (this.pendingFlipLang === detected) {
          this.pendingFlipCount += 1;
          if (this.pendingFlipCount >= 2) {
            this.dominantLang = detected;
            this.pendingFlipLang = null;
            this.pendingFlipCount = 0;
          }
        } else {
          this.pendingFlipLang = detected;
          this.pendingFlipCount = 1;
        }
      }
    }

    const effectiveSource: LangCode =
      detected === 'auto' ? this.dominantLang : detected;

    switch (policy) {
      case 'en-to-zh':
        return {
          sourceLang: effectiveSource,
          targetLang: 'zh',
          shouldTranslate: effectiveSource !== 'zh'
        };

      case 'zh-to-en':
        return {
          sourceLang: effectiveSource,
          targetLang: 'en',
          shouldTranslate: effectiveSource !== 'en'
        };

      case 'zh-skip-translation':
        if (effectiveSource === 'zh') {
          return { sourceLang: 'zh', targetLang: 'zh', shouldTranslate: false };
        }
        return { sourceLang: effectiveSource, targetLang: 'zh', shouldTranslate: true };

      case 'auto-bilingual':
      default:
        if (effectiveSource === 'zh') {
          return { sourceLang: 'zh', targetLang: 'en', shouldTranslate: true };
        }
        // Both 'en' and 'mixed' translate into clean natural Chinese
        return { sourceLang: effectiveSource, targetLang: 'zh', shouldTranslate: true };
    }
  }
}
