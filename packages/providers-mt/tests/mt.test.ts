import { describe, expect, it, vi } from 'vitest';
import { classifyDiscoveredModel, OmlxOpenAiCompatProvider } from '../src/index.js';

describe('providers-mt', () => {
  it('classifies oMLX models into asr vs mt-llm and recommends optimal prompt presets', () => {
    expect(classifyDiscoveredModel('Qwen3-ASR-1.7B')).toMatchObject({ category: 'asr' });
    expect(classifyDiscoveredModel('whisper-large-v3-turbo')).toMatchObject({ category: 'asr' });
    expect(classifyDiscoveredModel('distil_streaming_conformer_80ms_v2')).toMatchObject({
      category: 'asr'
    });
    expect(classifyDiscoveredModel('cohere-transcribe-2.0-nano-8bit')).toMatchObject({
      category: 'asr'
    });
    expect(classifyDiscoveredModel('Hy-MT3-30B-A3B-MLX-4bit')).toMatchObject({
      category: 'mt-llm',
      recommendedPreset: 'hy-mt3'
    });
    expect(classifyDiscoveredModel('translategemma-12b-it')).toMatchObject({
      category: 'mt-llm',
      recommendedPreset: 'translategemma'
    });
    expect(classifyDiscoveredModel('Qwen3-8B-MLX-4bit')).toMatchObject({
      category: 'mt-llm',
      recommendedPreset: 'qwen-no-think'
    });
  });

  it('streams SSE deltas from oMLX /v1/chat/completions and passes enable_thinking=false for qwen-no-think', async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"先别"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"推中路！"}}]}\n\n',
      'data: [DONE]\n\n'
    ].join('');

    const encoder = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload));
            controller.close();
          }
        }),
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        }
      )
    );

    const provider = new OmlxOpenAiCompatProvider({
      endpoint: { baseUrl: 'http://127.0.0.1:8000', apiKey: 'test-key', timeoutMs: 5000 },
      model: 'Qwen3-8B-MLX-4bit',
      preset: 'qwen-no-think',
      enableStreaming: true
    });

    const deltas: string[] = [];
    const out = await provider.translateStream(
      "Don't push mid yet!",
      { sourceLang: 'en', targetLang: 'zh', history: [] },
      (d) => deltas.push(d)
    );

    expect(out).toBe('先别推中路！');
    expect(deltas).toEqual(['先别', '先别推中路！']);

    const callInit = fetchSpy.mock.calls[0]?.[1];
    const reqBody = JSON.parse(String(callInit?.body)) as Record<string, unknown>;
    expect(reqBody.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect((callInit?.headers as Record<string, string>)['Authorization']).toBe('Bearer test-key');

    fetchSpy.mockRestore();
  });
});
