import type { DiscoveredModel, PromptPresetId } from '@omni-sub/protocol';

const ASR_PATTERNS = [
  /qwen.*asr/i,
  /whisper/i,
  /sensevoice/i,
  /parakeet/i,
  /moonshine/i,
  /paraformer/i,
  /conformer/i,
  /transcribe/i,
  /nemotron.*speech/i,
  /firered.*asr/i,
  /wav2vec/i,
  /hubert/i,
  /fun[-_]?asr/i,
  /(?:^|[-_/])(?:asr|stt)(?:$|[-_/])/i
];

const NON_MT_UTILITY_PATTERNS = [
  /embed/i,
  /rerank/i,
  /(?:^|[-_/])tts(?:$|[-_/])/i,
  /kokoro/i,
  /forcedaligner/i
];

export function recommendPromptPreset(modelId: string): PromptPresetId {
  const lower = modelId.toLowerCase();
  if (lower.includes('hy-mt') || lower.includes('hunyuan-mt')) {
    return 'hy-mt3';
  }
  if (lower.includes('translategemma')) {
    return 'translategemma';
  }
  return 'qwen-no-think';
}

export function classifyDiscoveredModel(id: string, ownedBy?: string): DiscoveredModel {
  if (ASR_PATTERNS.some((re) => re.test(id))) {
    return { id, category: 'asr', ownedBy };
  }
  if (NON_MT_UTILITY_PATTERNS.some((re) => re.test(id))) {
    return { id, category: 'unknown', ownedBy };
  }
  return {
    id,
    category: 'mt-llm',
    ownedBy,
    recommendedPreset: recommendPromptPreset(id)
  };
}
