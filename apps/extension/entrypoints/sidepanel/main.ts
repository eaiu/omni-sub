import type { ActiveSessionState, SubtitleCue, UiRequest, UiResponse } from '@omni-sub/protocol';
import { formatClockTime, TimelineStore } from '@omni-sub/core';
import { DocumentPipOverlay } from '@omni-sub/renderer';

const livePill = document.getElementById('livePill') as HTMLSpanElement;
const searchInput = document.getElementById('searchInput') as HTMLInputElement;
const countBadge = document.getElementById('countBadge') as HTMLSpanElement;
const pipBtn = document.getElementById('pipBtn') as HTMLButtonElement;
const exportSrtBtn = document.getElementById('exportSrtBtn') as HTMLButtonElement;
const exportMdBtn = document.getElementById('exportMdBtn') as HTMLButtonElement;
const clearBtn = document.getElementById('clearBtn') as HTMLButtonElement;
const transcriptList = document.getElementById('transcriptList') as HTMLElement;

const store = new TimelineStore(10_000, 4_000);
const docPip = new DocumentPipOverlay();
let activeTabId: number | null = null;
let searchQuery = '';
let renderTimer: ReturnType<typeof setTimeout> | null = null;

async function rpc(req: UiRequest): Promise<UiResponse> {
  return (await chrome.runtime.sendMessage(req)) as UiResponse;
}

function scheduleRender(immediate = false): void {
  if (immediate) {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    renderList();
    return;
  }
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderList();
  }, 80);
}

function renderList(): void {
  const allCues = store.getAll();
  const q = searchQuery.trim().toLowerCase();
  const cues = q
    ? allCues.filter(
        (c) =>
          c.sourceText.toLowerCase().includes(q) ||
          (c.translatedText ?? '').toLowerCase().includes(q)
      )
    : allCues;

  countBadge.textContent = q ? `${cues.length} / ${allCues.length} 句` : `${allCues.length} 句`;

  if (cues.length === 0) {
    transcriptList.textContent = '';
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = q
      ? `没有匹配「${searchQuery.trim()}」的字幕记录。`
      : '打开 YouTube/B站/任意带字幕网页将自动预翻译，或按 ⌥⇧L 开启 L3 实时音频双语字幕（点击任意卡片可跳转回看）。';
    transcriptList.appendChild(empty);
    return;
  }

  const shouldStickBottom =
    !q &&
    transcriptList.scrollHeight - transcriptList.scrollTop - transcriptList.clientHeight < 60;

  transcriptList.textContent = '';
  const frag = document.createDocumentFragment();

  for (const cue of cues) {
    const card = document.createElement('div');
    card.className = 'cue-card';
    card.addEventListener('click', () => {
      if (activeTabId !== null) {
        void rpc({ type: 'SEEK_ACTIVE_TAB', tabId: activeTabId, timeMs: cue.startMs });
      }
    });

    const head = document.createElement('div');
    head.className = 'cue-head';

    const timeEl = document.createElement('span');
    const sourceTag =
      cue.sourceType === 'L1_API'
        ? 'L1'
        : cue.sourceType === 'L2_SNIFF'
          ? 'L2嗅探'
          : cue.sourceType === 'L2_TRACK'
            ? 'L2'
            : cue.sourceType === 'L3_VOD_LOOKAHEAD'
              ? 'L3点播'
              : 'L3';
    timeEl.textContent =
      cue.latencyMs !== undefined && cue.latencyMs > 0
        ? `[${formatClockTime(cue.startMs)}] · ${sourceTag} · ${cue.latencyMs}ms`
        : `[${formatClockTime(cue.startMs)}] · ${sourceTag}`;

    const stageEl = document.createElement('span');
    stageEl.className = `cue-stage ${cue.stage === 'final' ? 'final' : ''}`;
    stageEl.textContent = cue.stage;

    head.append(timeEl, stageEl);

    const srcEl = document.createElement('div');
    srcEl.className = 'cue-src';
    srcEl.textContent = cue.sourceText;

    const dstEl = document.createElement('div');
    dstEl.className = 'cue-dst';
    dstEl.textContent = cue.translatedText ?? '';

    card.append(head, srcEl, dstEl);
    frag.appendChild(card);
  }

  transcriptList.appendChild(frag);

  if (shouldStickBottom) {
    transcriptList.scrollTop = transcriptList.scrollHeight;
  }
}

function downloadFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function updateSessionBadge(session: ActiveSessionState): void {
  livePill.className = 'pill';
  if (session.isCapturingAudio) {
    livePill.classList.add('live');
    livePill.textContent = session.liveTimeShiftActive
      ? `L3 直播时移 ${session.liveTimeShiftSec ?? 7}s · ${session.mtModel}`
      : `L3 实时识别 · ${session.mtModel}`;
  } else if (session.mode === 'L3_VOD' || session.isVodLookaheadActive) {
    livePill.classList.add('l2');
    const lead = Math.max(0, Math.round(session.bufferedAheadSec ?? 0));
    livePill.textContent = `L3 点播超前熟肉 +${lead}s`;
  } else if (session.mode === 'L1') {
    livePill.classList.add('l1');
    const prog =
      session.totalTrackCues && session.totalTrackCues > 0
        ? ` ${session.pretranslatedCount ?? 0}/${session.totalTrackCues}`
        : '';
    livePill.textContent = `L1 原生直采${prog}`;
  } else if (session.mode === 'L2') {
    livePill.classList.add('l2');
    const prog =
      session.totalTrackCues && session.totalTrackCues > 0
        ? ` ${session.pretranslatedCount ?? 0}/${session.totalTrackCues}`
        : '';
    livePill.textContent = `L2 字幕嗅探${prog}`;
  } else {
    livePill.textContent = '待机';
  }
}

async function loadTabTranscript(tabId: number | null): Promise<void> {
  activeTabId = tabId;
  store.clear();

  const statusResp = await rpc({ type: 'GET_STATUS', tabId: tabId ?? undefined });
  if (statusResp.ok && 'status' in statusResp) {
    updateSessionBadge(statusResp.status.session);
    docPip.setDisplayMode(statusResp.status.settings.displayMode);
  }

  const transcriptResp = await rpc({ type: 'GET_TRANSCRIPT', tabId: tabId ?? undefined });
  if (transcriptResp.ok && 'cues' in transcriptResp) {
    for (const c of transcriptResp.cues) store.upsert(c);
  }
  if (docPip.isOpen()) {
    docPip.renderCue(store.getLatest() ?? null);
  }
  scheduleRender(true);
}

const port = chrome.runtime.connect({ name: 'omnisub-ui' });
port.onMessage.addListener(
  (msg: {
    type: string;
    cue?: SubtitleCue;
    cues?: SubtitleCue[];
    tabId?: number;
    session?: ActiveSessionState;
  }) => {
    if (msg.tabId !== undefined && activeTabId !== null && msg.tabId !== activeTabId) {
      return;
    }

    if (msg.type === 'SESSION_STATUS' && msg.session) {
      updateSessionBadge(msg.session);
    } else if (msg.type === 'CUE_BATCH_SYNC' && msg.cues) {
      if (msg.tabId !== undefined) activeTabId = msg.tabId;
      store.clear();
      for (const c of msg.cues) store.upsert(c);
      scheduleRender(true);
    } else if (msg.type === 'CUE_UPSERT' && msg.cue) {
      if (msg.tabId !== undefined) activeTabId = msg.tabId;
      store.upsert(msg.cue);
      docPip.renderCue(msg.cue);
      scheduleRender(false);
    } else if (msg.type === 'CUE_CLEAR') {
      store.clear();
      docPip.renderCue(null);
      scheduleRender(true);
    }
  }
);

searchInput.addEventListener('input', () => {
  searchQuery = searchInput.value;
  scheduleRender(true);
});

// Opening Document PiP directly from SidePanel click guarantees valid transient user activation
pipBtn.addEventListener('click', async () => {
  if (!DocumentPipOverlay.isSupported()) {
    alert('当前浏览器不支持 Document Picture-in-Picture API（需要 Chrome/Edge 116+）');
    return;
  }
  await docPip.open(store.getLatest() ?? null);
});

exportSrtBtn.addEventListener('click', () => {
  downloadFile(`omnisub-${Date.now()}.srt`, store.exportToSrt(), 'text/plain;charset=utf-8');
});

exportMdBtn.addEventListener('click', () => {
  downloadFile(
    `omnisub-${Date.now()}.md`,
    store.exportToMarkdown(),
    'text/markdown;charset=utf-8'
  );
});

clearBtn.addEventListener('click', async () => {
  await rpc({ type: 'CLEAR_TRANSCRIPT', tabId: activeTabId ?? undefined });
  store.clear();
  scheduleRender(true);
});

chrome.tabs.onActivated?.addListener(({ tabId }) => {
  void loadTabTranscript(tabId);
});

void (async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await loadTabTranscript(tab?.id ?? null);
})();
