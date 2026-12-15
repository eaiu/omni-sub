import {
  BUILTIN_BENCHMARK_CASES,
  DEFAULT_SETTINGS,
  type AsrEngineId,
  type BenchmarkCandidateSpec,
  type BenchmarkRunReport,
  type BilingualPolicy,
  type DiscoveredModel,
  type DomainHint,
  type FastTrackEngineId,
  type LangCode,
  type OmniSubSettings,
  type PromptPresetId,
  type QualityMtEngineId,
  type UiRequest,
  type UiResponse
} from '@omni-sub/protocol';
import { recommendPromptPreset } from '@omni-sub/providers-mt';
import {
  bindLocalConfigFile,
  getBoundConfigFileName,
  readBoundLocalConfigFile,
  supportsLocalConfigBinding,
  syncConfigToBoundFile
} from '../../lib/config-file-sync.js';

const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const saveBtn = el<HTMLButtonElement>('saveBtn');
const saveToast = el<HTMLSpanElement>('saveToast');
const discoverBtn = el<HTMLButtonElement>('discoverBtn');
const connStatus = el<HTMLSpanElement>('connStatus');

const baseUrlInput = el<HTMLInputElement>('baseUrlInput');
const apiKeyInput = el<HTMLInputElement>('apiKeyInput');

const asrEngineSelect = el<HTMLSelectElement>('asrEngineSelect');
const asrModelInput = el<HTMLInputElement>('asrModelInput');
const asrModelsList = el<HTMLDataListElement>('asrModelsList');
const asrLangSelect = el<HTMLSelectElement>('asrLangSelect');
const vadRmsInput = el<HTMLInputElement>('vadRmsInput');
const vadSilenceInput = el<HTMLInputElement>('vadSilenceInput');
const maxChunkInput = el<HTMLInputElement>('maxChunkInput');

const fastTrackEngineSelect = el<HTMLSelectElement>('fastTrackEngineSelect');
const fastModelInput = el<HTMLInputElement>('fastModelInput');
const policySelect = el<HTMLSelectElement>('policySelect');
const qualityEngineSelect = el<HTMLSelectElement>('qualityEngineSelect');
const qualityModelInput = el<HTMLInputElement>('qualityModelInput');
const mtModelsList = el<HTMLDataListElement>('mtModelsList');
const promptPresetSelect = el<HTMLSelectElement>('promptPresetSelect');
const contextWindowInput = el<HTMLInputElement>('contextWindowInput');
const tempInput = el<HTMLInputElement>('tempInput');
const domainHintSelect = el<HTMLSelectElement>('domainHintSelect');
const customPromptField = el<HTMLLabelElement>('customPromptField');
const customPromptInput = el<HTMLTextAreaElement>('customPromptInput');

// Config Persistence DOM
const extensionIdPill = el<HTMLSpanElement>('extensionIdPill');
const exportConfigBtn = el<HTMLButtonElement>('exportConfigBtn');
const importConfigBtn = el<HTMLButtonElement>('importConfigBtn');
const importConfigFile = el<HTMLInputElement>('importConfigFile');
const bindConfigFileBtn = el<HTMLButtonElement>('bindConfigFileBtn');
const reloadBoundFileBtn = el<HTMLButtonElement>('reloadBoundFileBtn');
const boundFileStatusText = el<HTMLParagraphElement>('boundFileStatusText');

const fontSizeInput = el<HTMLInputElement>('fontSizeInput');
const targetScaleInput = el<HTMLInputElement>('targetScaleInput');
const bgOpacityInput = el<HTMLInputElement>('bgOpacityInput');
const orderSelect = el<HTMLSelectElement>('orderSelect');
const hoverPauseInput = el<HTMLInputElement>('hoverPauseInput');
const preferNativeTracksInput = el<HTMLInputElement>('preferNativeTracksInput');
const enableNetworkSnifferInput = el<HTMLInputElement>('enableNetworkSnifferInput');
const pretranslateLookaheadInput = el<HTMLInputElement>('pretranslateLookaheadInput');
const enablePersistentCacheInput = el<HTMLInputElement>('enablePersistentCacheInput');
const enableBatchTranslationInput = el<HTMLInputElement>('enableBatchTranslationInput');
const batchSizeInput = el<HTMLInputElement>('batchSizeInput');
const enableBackgroundPrefetchInput = el<HTMLInputElement>('enableBackgroundPrefetchInput');
const enableModelWarmupInput = el<HTMLInputElement>('enableModelWarmupInput');
const enableBufferLockInput = el<HTMLInputElement>('enableBufferLockInput');
const bufferLockLeadSecInput = el<HTMLInputElement>('bufferLockLeadSecInput');
const enableVodAudioLookaheadInput = el<HTMLInputElement>('enableVodAudioLookaheadInput');
const vodAudioLookaheadSecInput = el<HTMLInputElement>('vodAudioLookaheadSecInput');
const enableLiveTimeShiftInput = el<HTMLInputElement>('enableLiveTimeShiftInput');
const liveTimeShiftSecInput = el<HTMLInputElement>('liveTimeShiftSecInput');
const cacheStatsText = el<HTMLParagraphElement>('cacheStatsText');
const warmupBtn = el<HTMLButtonElement>('warmupBtn');
const clearCacheBtn = el<HTMLButtonElement>('clearCacheBtn');
const glossaryInput = el<HTMLTextAreaElement>('glossaryInput');

// Benchmark Lab DOM
const refreshBenchModelsBtn = el<HTMLButtonElement>('refreshBenchModelsBtn');
const runBenchBtn = el<HTMLButtonElement>('runBenchBtn');
const manualBenchModelInput = el<HTMLInputElement>('manualBenchModelInput');
const manualBenchPresetSelect = el<HTMLSelectElement>('manualBenchPresetSelect');
const addManualBenchBtn = el<HTMLButtonElement>('addManualBenchBtn');
const benchCandidatesBox = el<HTMLDivElement>('benchCandidatesBox');
const benchProgress = el<HTMLDivElement>('benchProgress');
const benchResultsWrap = el<HTMLDivElement>('benchResultsWrap');
const benchSummaryBody = el<HTMLTableSectionElement>('benchSummaryBody');
const benchDetailContainer = el<HTMLDivElement>('benchDetailContainer');

interface CandidateEntry {
  spec: BenchmarkCandidateSpec;
  checked: boolean;
}

let currentSettings: OmniSubSettings = { ...DEFAULT_SETTINGS };
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let benchCandidates: CandidateEntry[] = [
  {
    spec: { model: 'Hy-MT3-7B-MLX-6bit', preset: 'hy-mt3', engine: 'omlx-openai' },
    checked: true
  },
  {
    spec: { model: 'Hy-MT3-30B-A3B-MLX-4bit', preset: 'hy-mt3', engine: 'omlx-openai' },
    checked: true
  },
  {
    spec: { model: 'Chrome Built-in Translator', preset: 'hy-mt3', engine: 'chrome-translator' },
    checked: false
  }
];

async function rpc(req: UiRequest): Promise<UiResponse> {
  return (await chrome.runtime.sendMessage(req)) as UiResponse;
}

// Tabs switching
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    el(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

function serializeGlossary(glossary: Record<string, string>): string {
  return Object.entries(glossary)
    .map(([k, v]) => `${k} = ${v}`)
    .join('\n');
}

function parseGlossary(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sep = trimmed.includes('=') ? '=' : trimmed.includes('=>') ? '=>' : null;
    if (!sep) continue;
    const idx = trimmed.indexOf(sep);
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + sep.length).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

function populateForm(s: OmniSubSettings): void {
  currentSettings = s;
  baseUrlInput.value = s.endpoint.baseUrl;
  apiKeyInput.value = s.endpoint.apiKey;

  asrEngineSelect.value = s.asr.engine;
  asrModelInput.value = s.asr.model;
  asrLangSelect.value = s.asr.languageHint;
  vadRmsInput.value = String(s.asr.vadRmsThreshold);
  vadSilenceInput.value = String(s.asr.vadSilenceMs);
  maxChunkInput.value = String(s.asr.maxChunkMs);

  fastTrackEngineSelect.value = s.fastTrack.engine;
  fastModelInput.value = s.fastTrack.model;
  policySelect.value = s.bilingualPolicy;

  qualityEngineSelect.value = s.qualityMt.engine;
  qualityModelInput.value = s.qualityMt.model;
  promptPresetSelect.value = s.qualityMt.promptPreset;
  contextWindowInput.value = String(s.qualityMt.contextWindowSize);
  tempInput.value = String(s.qualityMt.temperature);
  domainHintSelect.value = s.qualityMt.domainHint;
  customPromptInput.value = s.qualityMt.customPromptTemplate;
  customPromptField.classList.toggle('hidden', s.qualityMt.promptPreset !== 'custom');

  fontSizeInput.value = String(s.overlayStyle.fontSizePx);
  targetScaleInput.value = String(s.overlayStyle.targetFontScale);
  bgOpacityInput.value = String(s.overlayStyle.bgOpacity);
  orderSelect.value = s.overlayStyle.order;
  hoverPauseInput.checked = s.overlayStyle.hoverPause;
  preferNativeTracksInput.checked = s.preferNativeTracks;
  enableNetworkSnifferInput.checked = s.enableNetworkSniffer;
  pretranslateLookaheadInput.value = String(s.pretranslateLookaheadSec);
  enablePersistentCacheInput.checked = s.enablePersistentCache;
  enableBatchTranslationInput.checked = s.enableBatchTranslation;
  batchSizeInput.value = String(s.batchSize);
  enableBackgroundPrefetchInput.checked = s.enableBackgroundPrefetch;
  enableModelWarmupInput.checked = s.enableModelWarmup;

  enableBufferLockInput.checked = s.subbedSync.enableBufferLock;
  bufferLockLeadSecInput.value = String(s.subbedSync.bufferLockLeadSec);
  enableVodAudioLookaheadInput.checked = s.subbedSync.enableVodAudioLookahead;
  vodAudioLookaheadSecInput.value = String(s.subbedSync.vodAudioLookaheadSec);
  enableLiveTimeShiftInput.checked = s.subbedSync.enableLiveTimeShift;
  liveTimeShiftSecInput.value = String(s.subbedSync.liveTimeShiftSec);

  glossaryInput.value = serializeGlossary(s.glossary);
}

function collectPatch(): Partial<OmniSubSettings> {
  return {
    endpoint: {
      baseUrl: baseUrlInput.value.trim() || 'http://127.0.0.1:8000',
      apiKey: apiKeyInput.value.trim(),
      timeoutMs: currentSettings.endpoint.timeoutMs
    },
    asr: {
      engine: asrEngineSelect.value as AsrEngineId,
      model: asrModelInput.value.trim() || 'Qwen3-ASR-1.7B',
      languageHint: asrLangSelect.value as LangCode,
      hotwords: currentSettings.asr.hotwords,
      vadRmsThreshold: Number(vadRmsInput.value) || 0.012,
      vadSilenceMs: Number(vadSilenceInput.value) || 320,
      maxChunkMs: Number(maxChunkInput.value) || 3600
    },
    fastTrack: {
      engine: fastTrackEngineSelect.value as FastTrackEngineId,
      model: fastModelInput.value.trim() || 'Hy-MT3-1.8B',
      promptPreset: recommendPromptPreset(fastModelInput.value.trim() || 'Hy-MT3-1.8B')
    },
    qualityMt: {
      engine: qualityEngineSelect.value as QualityMtEngineId,
      model: qualityModelInput.value.trim() || 'Hy-MT3-7B-MLX-6bit',
      promptPreset: promptPresetSelect.value as PromptPresetId,
      customPromptTemplate: customPromptInput.value,
      temperature: Number(tempInput.value) || 0.25,
      contextWindowSize: Number(contextWindowInput.value) || 4,
      domainHint: domainHintSelect.value as DomainHint,
      enableStreaming: true
    },
    bilingualPolicy: policySelect.value as BilingualPolicy,
    overlayStyle: {
      ...currentSettings.overlayStyle,
      fontSizePx: Number(fontSizeInput.value) || 20,
      targetFontScale: Number(targetScaleInput.value) || 1.05,
      bgOpacity: Number(bgOpacityInput.value) || 0.72,
      order: orderSelect.value as 'source-top' | 'target-top',
      hoverPause: hoverPauseInput.checked
    },
    preferNativeTracks: preferNativeTracksInput.checked,
    enableNetworkSniffer: enableNetworkSnifferInput.checked,
    pretranslateLookaheadSec: Math.max(15, Math.min(180, Number(pretranslateLookaheadInput.value) || 60)),
    enablePersistentCache: enablePersistentCacheInput.checked,
    enableBatchTranslation: enableBatchTranslationInput.checked,
    batchSize: Math.max(2, Math.min(12, Math.round(Number(batchSizeInput.value) || 6))),
    enableBackgroundPrefetch: enableBackgroundPrefetchInput.checked,
    enableModelWarmup: enableModelWarmupInput.checked,
    subbedSync: {
      ...currentSettings.subbedSync,
      enableBufferLock: enableBufferLockInput.checked,
      bufferLockLeadSec: Math.max(4, Math.min(20, Math.round(Number(bufferLockLeadSecInput.value) || 8))),
      enableVodAudioLookahead: enableVodAudioLookaheadInput.checked,
      vodAudioLookaheadSec: Math.max(
        15,
        Math.min(120, Math.round(Number(vodAudioLookaheadSecInput.value) || 45))
      ),
      enableLiveTimeShift: enableLiveTimeShiftInput.checked,
      liveTimeShiftSec: Math.max(5, Math.min(12, Math.round(Number(liveTimeShiftSecInput.value) || 7)))
    },
    glossary: parseGlossary(glossaryInput.value)
  };
}

function showSavedToast(text = '已保存并热生效'): void {
  saveToast.textContent = text;
  saveToast.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    saveToast.classList.add('hidden');
  }, 2400);
}

function renderBenchCandidates(): void {
  benchCandidatesBox.textContent = '';
  for (let i = 0; i < benchCandidates.length; i++) {
    const entry = benchCandidates[i]!;
    const row = document.createElement('div');
    row.className = 'cand-item';

    const left = document.createElement('label');
    left.className = 'cand-left';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = entry.checked;
    cb.addEventListener('change', () => {
      entry.checked = cb.checked;
    });

    const name = document.createElement('span');
    name.className = 'cand-name';
    name.textContent = entry.spec.model;

    const tag = document.createElement('span');
    tag.className = 'cand-tag';
    tag.textContent =
      entry.spec.engine === 'chrome-translator'
        ? 'Chrome 内置基线'
        : `preset: ${entry.spec.preset}`;

    left.append(cb, name, tag);

    const right = document.createElement('div');
    right.className = 'inline-actions';
    if (entry.spec.engine === 'omlx-openai') {
      const sel = document.createElement('select');
      sel.style.width = '145px';
      for (const p of ['hy-mt3', 'translategemma', 'qwen-no-think', 'custom'] as PromptPresetId[]) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        opt.selected = entry.spec.preset === p;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => {
        entry.spec.preset = sel.value as PromptPresetId;
        tag.textContent = `preset: ${entry.spec.preset}`;
      });
      right.appendChild(sel);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'btn-secondary';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', () => {
      benchCandidates.splice(i, 1);
      renderBenchCandidates();
    });
    right.appendChild(delBtn);

    row.append(left, right);
    benchCandidatesBox.appendChild(row);
  }
}

function populateDiscoveredModels(models: DiscoveredModel[]): void {
  asrModelsList.textContent = '';
  mtModelsList.textContent = '';

  const discoveredMt: CandidateEntry[] = [];

  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    if (m.category === 'asr') {
      asrModelsList.appendChild(opt);
    } else if (m.category === 'mt-llm') {
      mtModelsList.appendChild(opt);
      discoveredMt.push({
        spec: {
          model: m.id,
          preset: m.recommendedPreset ?? recommendPromptPreset(m.id),
          engine: 'omlx-openai'
        },
        checked: true
      });
    }
  }

  if (discoveredMt.length > 0) {
    benchCandidates = [
      ...discoveredMt,
      {
        spec: {
          model: 'Chrome Built-in Translator',
          preset: 'hy-mt3',
          engine: 'chrome-translator'
        },
        checked: false
      }
    ];
    renderBenchCandidates();
  }
}

async function discoverModels(): Promise<void> {
  connStatus.className = 'status-pill';
  connStatus.textContent = '正在探测 oMLX...';
  const baseUrl = baseUrlInput.value.trim() || 'http://127.0.0.1:8000';
  const apiKey = apiKeyInput.value.trim();

  const healthResp = await rpc({ type: 'HEALTH_CHECK', baseUrl, apiKey });
  if (!healthResp.ok || !('health' in healthResp) || !healthResp.health.ok) {
    connStatus.className = 'status-pill err';
    connStatus.textContent =
      healthResp.ok && 'health' in healthResp
        ? `连接失败: ${healthResp.health.error}`
        : '连接失败';
    return;
  }

  connStatus.className = 'status-pill ok';
  connStatus.textContent = `已连接 (${healthResp.health.latencyMs}ms · ${healthResp.health.modelCount} 个模型)`;

  const modelsResp = await rpc({ type: 'FETCH_OMLX_MODELS', baseUrl, apiKey });
  if (modelsResp.ok && 'models' in modelsResp) {
    populateDiscoveredModels(modelsResp.models);
  }
}

function renderBenchmarkReport(report: BenchmarkRunReport): void {
  benchResultsWrap.classList.remove('hidden');
  benchSummaryBody.textContent = '';
  benchDetailContainer.textContent = '';

  const sorted = [...report.summaries].sort((a, b) => {
    if (a.successCount === 0 && b.successCount > 0) return 1;
    if (b.successCount === 0 && a.successCount > 0) return -1;
    return a.avgTotalMs - b.avgTotalMs;
  });

  for (const s of sorted) {
    const tr = document.createElement('tr');
    const cells = [
      s.spec.model,
      s.spec.engine === 'chrome-translator' ? 'Chrome 内置' : s.spec.preset,
      `${s.coldTtftMs} ms`,
      `${s.warmAvgTtftMs} ms`,
      `${s.avgTotalMs} ms`,
      `${s.p95TotalMs} ms`,
      `${s.avgTokPerSec} tok/s`,
      `${s.successCount}/${s.successCount + s.failCount}`
    ];

    for (const val of cells) {
      const td = document.createElement('td');
      td.textContent = val;
      tr.appendChild(td);
    }

    const actionTd = document.createElement('td');
    const applyBtn = document.createElement('button');
    applyBtn.className = 'btn-secondary';
    applyBtn.textContent = '设为当前主力';
    applyBtn.addEventListener('click', async () => {
      const patch: Partial<OmniSubSettings> =
        s.spec.engine === 'chrome-translator'
          ? { qualityMt: { ...currentSettings.qualityMt, engine: 'chrome-translator' } }
          : {
              qualityMt: {
                ...currentSettings.qualityMt,
                engine: 'omlx-openai',
                model: s.spec.model,
                promptPreset: s.spec.preset
              }
            };
      const resp = await rpc({ type: 'UPDATE_SETTINGS', patch });
      if (resp.ok && 'settings' in resp) {
        populateForm(resp.settings);
        const synced = await syncConfigToBoundFile(resp.settings, false);
        showSavedToast(synced ? '已切换并同步至本机配置' : '已保存并热生效');
      }
    });
    actionTd.appendChild(applyBtn);
    tr.appendChild(actionTd);
    benchSummaryBody.appendChild(tr);
  }

  // Side-by-side quality comparison per test case
  for (const testCase of BUILTIN_BENCHMARK_CASES) {
    const block = document.createElement('div');
    block.className = 'case-block';

    const cat = document.createElement('div');
    cat.className = 'case-cat';
    cat.textContent = `${testCase.categoryLabel} · [${testCase.id}]`;

    const src = document.createElement('div');
    src.className = 'case-src';
    src.textContent = `原文：${testCase.sourceText}`;

    const outputs = document.createElement('div');
    outputs.className = 'case-outputs';

    for (const s of sorted) {
      const res = s.results.find((r) => r.caseId === testCase.id);
      if (!res) continue;

      const row = document.createElement('div');
      row.className = 'case-out-row';

      const m = document.createElement('div');
      m.className = 'case-out-model';
      m.textContent = s.spec.model;

      const txt = document.createElement('div');
      txt.className = res.error ? 'case-out-text case-out-err' : 'case-out-text';
      txt.textContent = res.error ? `错误: ${res.error}` : res.translatedText;

      const stat = document.createElement('div');
      stat.className = 'case-out-stat';
      stat.textContent = res.error ? '-' : `TTFT ${res.ttftMs}ms / ${res.totalMs}ms`;

      row.append(m, txt, stat);
      outputs.appendChild(row);
    }

    block.append(cat, src, outputs);
    benchDetailContainer.appendChild(block);
  }
}

async function refreshBoundFileUi(): Promise<void> {
  if (!supportsLocalConfigBinding()) {
    bindConfigFileBtn.classList.add('hidden');
    reloadBoundFileBtn.classList.add('hidden');
    return;
  }
  const boundName = await getBoundConfigFileName();
  if (boundName) {
    boundFileStatusText.textContent = `已绑定本机配置文件：${boundName} ✓（每次保存配置时自动同步落盘）`;
    reloadBoundFileBtn.classList.remove('hidden');
  } else {
    reloadBoundFileBtn.classList.add('hidden');
  }
}

function triggerJsonDownload(filename: string, rawJson: string): void {
  const blob = new Blob([rawJson], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Event listeners
promptPresetSelect.addEventListener('change', () => {
  customPromptField.classList.toggle('hidden', promptPresetSelect.value !== 'custom');
});

qualityModelInput.addEventListener('change', () => {
  const rec = recommendPromptPreset(qualityModelInput.value.trim());
  if (promptPresetSelect.value !== 'custom') {
    promptPresetSelect.value = rec;
  }
});

saveBtn.addEventListener('click', async () => {
  const resp = await rpc({ type: 'UPDATE_SETTINGS', patch: collectPatch() });
  if (resp.ok && 'settings' in resp) {
    populateForm(resp.settings);
    const synced = await syncConfigToBoundFile(resp.settings, true);
    showSavedToast(synced ? '已保存并同步至本机配置文件' : '已保存并热生效');
  }
});

exportConfigBtn.addEventListener('click', async () => {
  // Save any unsaved edits first so export reflects what user sees
  await rpc({ type: 'UPDATE_SETTINGS', patch: collectPatch() });
  const resp = await rpc({ type: 'EXPORT_SETTINGS' });
  if (resp.ok && 'exportedJson' in resp) {
    triggerJsonDownload('omnisub-config.json', resp.exportedJson);
    showSavedToast('已导出 omnisub-config.json');
  } else if (!resp.ok) {
    alert(`导出失败：${resp.error}`);
  }
});

importConfigBtn.addEventListener('click', () => {
  importConfigFile.value = '';
  importConfigFile.click();
});

importConfigFile.addEventListener('change', async () => {
  const file = importConfigFile.files?.[0];
  if (!file) return;
  try {
    const rawJson = await file.text();
    const resp = await rpc({ type: 'IMPORT_SETTINGS', rawJson });
    if (resp.ok && 'settings' in resp) {
      populateForm(resp.settings);
      await syncConfigToBoundFile(resp.settings, false);
      showSavedToast(`已导入 ${file.name} 并热生效`);
    } else if (!resp.ok) {
      alert(`导入失败：${resp.error}`);
    }
  } catch (err) {
    alert(`读取配置文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

bindConfigFileBtn.addEventListener('click', async () => {
  try {
    const saveResp = await rpc({ type: 'UPDATE_SETTINGS', patch: collectPatch() });
    const latest =
      saveResp.ok && 'settings' in saveResp ? saveResp.settings : currentSettings;
    const filename = await bindLocalConfigFile(latest);
    await refreshBoundFileUi();
    showSavedToast(`已绑定并写入 ${filename}`);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    alert(`绑定本机配置文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

reloadBoundFileBtn.addEventListener('click', async () => {
  try {
    const rawJson = await readBoundLocalConfigFile();
    if (!rawJson) {
      alert('未能读取已绑定的本机配置文件（可能未授权或文件已移动）');
      return;
    }
    const resp = await rpc({ type: 'IMPORT_SETTINGS', rawJson });
    if (resp.ok && 'settings' in resp) {
      populateForm(resp.settings);
      showSavedToast('已从绑定配置文件恢复');
    } else if (!resp.ok) {
      alert(`恢复失败：${resp.error}`);
    }
  } catch (err) {
    alert(`读取绑定配置文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

discoverBtn.addEventListener('click', () => {
  void discoverModels();
});

refreshBenchModelsBtn.addEventListener('click', () => {
  void discoverModels();
});

addManualBenchBtn.addEventListener('click', () => {
  const model = manualBenchModelInput.value.trim();
  if (!model) return;
  const preset = manualBenchPresetSelect.value as PromptPresetId;
  benchCandidates.push({
    spec: { model, preset, engine: 'omlx-openai' },
    checked: true
  });
  manualBenchModelInput.value = '';
  renderBenchCandidates();
});

runBenchBtn.addEventListener('click', async () => {
  const selected = benchCandidates.filter((c) => c.checked).map((c) => c.spec);
  if (selected.length === 0) {
    alert('请至少勾选一个候选模型');
    return;
  }

  // Save latest endpoint & glossary settings first so background uses up-to-date config
  await rpc({ type: 'UPDATE_SETTINGS', patch: collectPatch() });

  runBenchBtn.disabled = true;
  benchProgress.classList.remove('hidden');
  benchProgress.textContent = `正在测试 ${selected.length} 个候选模型 × ${BUILTIN_BENCHMARK_CASES.length} 条标准语料，请稍候...`;

  try {
    const resp = await rpc({ type: 'RUN_BENCHMARK', candidates: selected });
    if (!resp.ok || !('report' in resp)) {
      benchProgress.textContent = `测速失败: ${resp.ok ? '响应异常' : resp.error}`;
      return;
    }
    const elapsedSec = ((resp.report.completedAt - resp.report.startedAt) / 1000).toFixed(1);
    benchProgress.textContent = `测速完成（总耗时 ${elapsedSec}s），你可以直接对比下方延迟与译文，点击「设为当前主力」一键热切换。`;
    renderBenchmarkReport(resp.report);
  } finally {
    runBenchBtn.disabled = false;
  }
});

async function refreshCacheStats(): Promise<void> {
  const resp = await rpc({ type: 'GET_CACHE_STATS' });
  if (resp.ok && 'cacheStats' in resp) {
    const s = resp.cacheStats;
    const pct = Math.round(s.hitRate * 100);
    cacheStatsText.textContent = `本地缓存：${s.persistentEntries} 条译文（内存热区 ${s.memoryEntries} 条 · 累计命中 ${s.hitCount} 次 / 命中率 ${pct}%）`;
  }
}

warmupBtn.addEventListener('click', async () => {
  warmupBtn.disabled = true;
  warmupBtn.textContent = '正在预热模型...';
  try {
    await rpc({ type: 'UPDATE_SETTINGS', patch: collectPatch() });
    const resp = await rpc({ type: 'WARMUP_MODEL' });
    warmupBtn.textContent = resp.ok ? '预热完成 ✓' : '预热失败';
    setTimeout(() => {
      warmupBtn.textContent = '立即预热主力模型';
    }, 1800);
  } finally {
    warmupBtn.disabled = false;
  }
});

clearCacheBtn.addEventListener('click', async () => {
  clearCacheBtn.disabled = true;
  try {
    const resp = await rpc({ type: 'CLEAR_TRANSLATION_CACHE' });
    if (resp.ok) {
      await refreshCacheStats();
      showSavedToast();
    }
  } finally {
    clearCacheBtn.disabled = false;
  }
});

// Initial load
void (async () => {
  if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    extensionIdPill.textContent = `ID 已锁定 · ${chrome.runtime.id}`;
  }
  const resp = await rpc({ type: 'GET_SETTINGS' });
  if (resp.ok && 'settings' in resp) {
    populateForm(resp.settings);
  }
  renderBenchCandidates();
  void refreshBoundFileUi();
  void refreshCacheStats();
  void discoverModels();
})();
