import type { LangCode, TargetLang } from './cue.js';
import type { DomainHint, PromptPresetId } from './settings.js';

export type BenchmarkSuiteCategory =
  | 'kick-slang-en-zh'
  | 'tech-lecture-en-zh'
  | 'bilibili-codeswitch'
  | 'zh-to-en';

export interface BenchmarkCase {
  id: string;
  category: BenchmarkSuiteCategory;
  categoryLabel: string;
  sourceLang: LangCode;
  targetLang: TargetLang;
  domainHint: DomainHint;
  sourceText: string;
  history: Array<{ src: string; dst: string }>;
}

export interface BenchmarkCandidateSpec {
  model: string;
  preset: PromptPresetId;
  engine: 'omlx-openai' | 'chrome-translator';
}

export interface BenchmarkCaseResult {
  caseId: string;
  category: BenchmarkSuiteCategory;
  sourceText: string;
  translatedText: string;
  ttftMs: number;
  totalMs: number;
  outputChars: number;
  estimatedTokPerSec: number;
  error?: string;
}

export interface BenchmarkModelSummary {
  spec: BenchmarkCandidateSpec;
  coldTtftMs: number;
  warmAvgTtftMs: number;
  avgTotalMs: number;
  p95TotalMs: number;
  avgTokPerSec: number;
  successCount: number;
  failCount: number;
  results: BenchmarkCaseResult[];
}

export interface BenchmarkRunReport {
  startedAt: number;
  completedAt: number;
  endpointBaseUrl: string;
  summaries: BenchmarkModelSummary[];
}

export const BUILTIN_BENCHMARK_CASES: BenchmarkCase[] = [
  // 1. Kick / Gaming Livestream Slang (EN -> ZH)
  {
    id: 'kick-1',
    category: 'kick-slang-en-zh',
    categoryLabel: 'Kick 直播口语 / 游戏黑话 (EN→ZH)',
    sourceLang: 'en',
    targetLang: 'zh',
    domainHint: 'gaming',
    sourceText: "Yo chat, don't push mid yet, their jungler is literally camping bush right now.",
    history: []
  },
  {
    id: 'kick-2',
    category: 'kick-slang-en-zh',
    categoryLabel: 'Kick 直播口语 / 游戏黑话 (EN→ZH)',
    sourceLang: 'en',
    targetLang: 'zh',
    domainHint: 'gaming',
    sourceText: 'No shot he actually clutched that 1v3 with ten HP, that guy is cracked out of his mind!',
    history: [
      {
        src: "Yo chat, don't push mid yet, their jungler is literally camping bush right now.",
        dst: '兄弟们先别推中路，对面打野这会儿就在草里蹲着呢。'
      }
    ]
  },
  {
    id: 'kick-3',
    category: 'kick-slang-en-zh',
    categoryLabel: 'Kick 直播口语 / 游戏黑话 (EN→ZH)',
    sourceLang: 'en',
    targetLang: 'zh',
    domainHint: 'livestream',
    sourceText: 'Hold up, let me run that clip back—I swear my ping spiked right when I popped ult.',
    history: [
      {
        src: 'No shot he actually clutched that 1v3 with ten HP, that guy is cracked out of his mind!',
        dst: '不是吧，他十滴血居然一打三翻盘了，这哥们操作太离谱了！'
      }
    ]
  },

  // 2. YouTube Tech Lecture (EN -> ZH)
  {
    id: 'tech-1',
    category: 'tech-lecture-en-zh',
    categoryLabel: 'YouTube 硬核技术讲座 (EN→ZH)',
    sourceLang: 'en',
    targetLang: 'zh',
    domainHint: 'tech',
    sourceText:
      'Because unified memory eliminates explicit PCIe transfers, Apple Silicon can saturate memory bandwidth during MoE decode.',
    history: []
  },
  {
    id: 'tech-2',
    category: 'tech-lecture-en-zh',
    categoryLabel: 'YouTube 硬核技术讲座 (EN→ZH)',
    sourceLang: 'en',
    targetLang: 'zh',
    domainHint: 'tech',
    sourceText:
      'If we pin the system prompt prefix in a tiered KV cache, time-to-first-token drops dramatically across consecutive subtitle lines.',
    history: [
      {
        src: 'Because unified memory eliminates explicit PCIe transfers, Apple Silicon can saturate memory bandwidth during MoE decode.',
        dst: '由于统一内存省去了显式的 PCIe 数据拷贝，Apple Silicon 在 MoE 解码阶段可以充分吃满内存带宽。'
      }
    ]
  },

  // 3. Bilibili Code-Switching (Mixed EN+ZH -> ZH)
  {
    id: 'bili-1',
    category: 'bilibili-codeswitch',
    categoryLabel: 'B站中英夹杂技术视频 (Mixed→ZH)',
    sourceLang: 'mixed',
    targetLang: 'zh',
    domainHint: 'tech',
    sourceText:
      '这一步我们直接把 AudioWorklet 的 PCM buffer 通过 WebSocket 推给本地的 inference server，避免 main thread 卡顿。',
    history: []
  },
  {
    id: 'bili-2',
    category: 'bilibili-codeswitch',
    categoryLabel: 'B站中英夹杂技术视频 (Mixed→ZH)',
    sourceLang: 'mixed',
    targetLang: 'zh',
    domainHint: 'tech',
    sourceText:
      '如果它的 latency 飙高了，我们就用 AbortController 把过期的 draft request 给 cancel 掉，防止 backpressure 越积越多。',
    history: [
      {
        src: '这一步我们直接把 AudioWorklet 的 PCM buffer 通过 WebSocket 推给本地的 inference server，避免 main thread 卡顿。',
        dst: '这一步我们直接把音频处理线程的 PCM 缓冲区通过 WebSocket 推送给本地推理服务，避免主线程卡顿。'
      }
    ]
  },

  // 4. Chinese -> English (Bidirectional Support)
  {
    id: 'zh-en-1',
    category: 'zh-to-en',
    categoryLabel: '纯中文转英文双向对照 (ZH→EN)',
    sourceLang: 'zh',
    targetLang: 'en',
    domainHint: 'general',
    sourceText: '这个架构最大的好处就是高度解耦，以后换任何本地大模型都不用改核心代码。',
    history: []
  },
  {
    id: 'zh-en-2',
    category: 'zh-to-en',
    categoryLabel: '纯中文转英文双向对照 (ZH→EN)',
    sourceLang: 'zh',
    targetLang: 'en',
    domainHint: 'livestream',
    sourceText: '刚才那波团战节奏太快了，我们倒回去慢放看一下到底是谁先开的团。',
    history: [
      {
        src: '这个架构最大的好处就是高度解耦，以后换任何本地大模型都不用改核心代码。',
        dst: 'The biggest advantage of this architecture is high decoupling—swapping in any local LLM later requires zero changes to the core code.'
      }
    ]
  }
];
