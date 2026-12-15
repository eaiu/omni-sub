import type {
  BenchmarkCandidateSpec,
  BenchmarkCase,
  BenchmarkCaseResult,
  BenchmarkModelSummary,
  BenchmarkRunReport
} from '@omni-sub/protocol';
import { BUILTIN_BENCHMARK_CASES } from '@omni-sub/protocol';
import { cleanTranslatedOutput } from './postprocess.js';
import type { TranslationInvokeContext, TranslationRunner } from './dual-track-scheduler.js';

export type BenchmarkRunnerFactory = (spec: BenchmarkCandidateSpec) => TranslationRunner;

export async function runTranslationBenchmark(params: {
  candidates: BenchmarkCandidateSpec[];
  createRunner: BenchmarkRunnerFactory;
  endpointBaseUrl: string;
  glossary?: Record<string, string>;
  cases?: BenchmarkCase[];
  signal?: AbortSignal;
}): Promise<BenchmarkRunReport> {
  const startedAt = Date.now();
  const cases = params.cases && params.cases.length > 0 ? params.cases : BUILTIN_BENCHMARK_CASES;
  const summaries: BenchmarkModelSummary[] = [];

  for (const spec of params.candidates) {
    if (params.signal?.aborted) break;
    const runner = params.createRunner(spec);
    const results: BenchmarkCaseResult[] = [];

    for (const testCase of cases) {
      if (params.signal?.aborted) break;

      const t0 = performance.now();
      let ttftMs = -1;

      const ctx: TranslationInvokeContext = {
        sourceLang: testCase.sourceLang,
        targetLang: testCase.targetLang,
        history: testCase.history,
        glossary: params.glossary,
        domainHint: testCase.domainHint
      };

      try {
        const raw = await runner.translateStream(
          testCase.sourceText,
          ctx,
          (partial) => {
            if (ttftMs < 0 && partial.trim().length > 0) {
              ttftMs = performance.now() - t0;
            }
          },
          params.signal
        );
        const totalMs = Math.max(1, performance.now() - t0);
        if (ttftMs < 0) ttftMs = totalMs;

        const translatedText = cleanTranslatedOutput(raw);
        const outputChars = translatedText.length;
        // Rough multilingual token estimate (CJK ~ 1 char/tok, Latin ~ 4 chars/tok)
        const cjkChars = (translatedText.match(/[\u4E00-\u9FFF]/g) ?? []).length;
        const otherChars = Math.max(0, outputChars - cjkChars);
        const estTokens = Math.max(1, cjkChars + Math.ceil(otherChars / 4));
        const decodeSec = Math.max(0.005, (totalMs - ttftMs * 0.5) / 1000);
        const estimatedTokPerSec = Number((estTokens / decodeSec).toFixed(1));

        results.push({
          caseId: testCase.id,
          category: testCase.category,
          sourceText: testCase.sourceText,
          translatedText,
          ttftMs: Math.round(ttftMs),
          totalMs: Math.round(totalMs),
          outputChars,
          estimatedTokPerSec
        });
      } catch (err) {
        const totalMs = Math.round(performance.now() - t0);
        results.push({
          caseId: testCase.id,
          category: testCase.category,
          sourceText: testCase.sourceText,
          translatedText: '',
          ttftMs: totalMs,
          totalMs,
          outputChars: 0,
          estimatedTokPerSec: 0,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    const okResults = results.filter((r) => !r.error);
    const coldTtftMs = okResults[0]?.ttftMs ?? 0;
    const warmResults = okResults.length > 1 ? okResults.slice(1) : okResults;
    const warmAvgTtftMs =
      warmResults.length > 0
        ? Math.round(warmResults.reduce((sum, r) => sum + r.ttftMs, 0) / warmResults.length)
        : 0;

    const totalsSorted = okResults.map((r) => r.totalMs).sort((a, b) => a - b);
    const avgTotalMs =
      totalsSorted.length > 0
        ? Math.round(totalsSorted.reduce((sum, v) => sum + v, 0) / totalsSorted.length)
        : 0;
    const p95Idx = Math.min(
      totalsSorted.length - 1,
      Math.max(0, Math.ceil(totalsSorted.length * 0.95) - 1)
    );
    const p95TotalMs = totalsSorted[p95Idx] ?? 0;

    const avgTokPerSec =
      okResults.length > 0
        ? Number(
            (
              okResults.reduce((sum, r) => sum + r.estimatedTokPerSec, 0) / okResults.length
            ).toFixed(1)
          )
        : 0;

    summaries.push({
      spec,
      coldTtftMs,
      warmAvgTtftMs,
      avgTotalMs,
      p95TotalMs,
      avgTokPerSec,
      successCount: okResults.length,
      failCount: results.length - okResults.length,
      results
    });
  }

  return {
    startedAt,
    completedAt: Date.now(),
    endpointBaseUrl: params.endpointBaseUrl,
    summaries
  };
}
