import type {
  ActiveSessionState,
  BilingualPolicy,
  DisplayMode,
  UiRequest,
  UiResponse,
  UiStatusResponse
} from '@omni-sub/protocol';

const healthBadge = document.getElementById('healthBadge') as HTMLSpanElement;
const toggleCaptureBtn = document.getElementById('toggleCaptureBtn') as HTMLButtonElement;
const toggleCaptureLabel = document.getElementById('toggleCaptureLabel') as HTMLSpanElement;
const errorBanner = document.getElementById('errorBanner') as HTMLDivElement;
const modePill = document.getElementById('modePill') as HTMLSpanElement;
const sessionInfo = document.getElementById('sessionInfo') as HTMLSpanElement;
const mutePageToggle = document.getElementById('mutePageToggle') as HTMLInputElement;
const nativeTrackCard = document.getElementById('nativeTrackCard') as HTMLElement;
const pretranslateProgress = document.getElementById('pretranslateProgress') as HTMLSpanElement;
const trackSelect = document.getElementById('trackSelect') as HTMLSelectElement;
const pretranslateBar = document.getElementById('pretranslateBar') as HTMLDivElement;
const displayModeGroup = document.getElementById('displayModeGroup') as HTMLDivElement;
const policySelect = document.getElementById('policySelect') as HTMLSelectElement;
const asrModelPill = document.getElementById('asrModelPill') as HTMLElement;
const mtModelPill = document.getElementById('mtModelPill') as HTMLElement;
const cacheStatsRow = document.getElementById('cacheStatsRow') as HTMLElement;
const cacheStatsPill = document.getElementById('cacheStatsPill') as HTMLElement;
const openSidePanelBtn = document.getElementById('openSidePanelBtn') as HTMLButtonElement;
const openOptionsBtn = document.getElementById('openOptionsBtn') as HTMLButtonElement;

let currentTabId: number | null = null;
let currentStatus: UiStatusResponse | null = null;

async function rpc(req: UiRequest): Promise<UiResponse> {
  return (await chrome.runtime.sendMessage(req)) as UiResponse;
}

function showError(msg?: string): void {
  if (!msg) {
    errorBanner.classList.add('hidden');
    errorBanner.textContent = '';
    return;
  }
  errorBanner.classList.remove('hidden');
  errorBanner.textContent = msg;
}

function renderProgress(translated: number, total: number): void {
  if (total <= 0) {
    pretranslateProgress.textContent = '待加载';
    pretranslateBar.style.width = '0%';
    return;
  }
  const pct = Math.min(100, Math.round((translated / total) * 100));
  pretranslateProgress.textContent = `已预翻 ${translated} / ${total} 句 (${pct}%)`;
  pretranslateBar.style.width = `${pct}%`;
}

function renderStatus(status: UiStatusResponse): void {
  currentStatus = status;
  const isLiveOnThisTab =
    status.session.isCapturingAudio && status.session.activeTabId === currentTabId;

  toggleCaptureBtn.classList.toggle('active', isLiveOnThisTab);
  toggleCaptureLabel.textContent = isLiveOnThisTab
    ? '停止 L3 实时音频识别'
    : '开启 L3 实时音频识别 (无字幕兜底)';

  modePill.className = 'mode-pill';
  if (isLiveOnThisTab) {
    modePill.classList.add('mode-l3');
    modePill.textContent = 'L3 实时音频';
    sessionInfo.textContent = `已识别 ${status.transcriptCount} 句`;
  } else if (status.session.mode === 'L1') {
    modePill.classList.add('mode-l1');
    modePill.textContent = 'L1 原生直采 (0延迟)';
    sessionInfo.textContent = status.session.activeTrackLabel ?? '已挂载原生字幕';
  } else if (status.session.mode === 'L2') {
    modePill.classList.add('mode-l2');
    modePill.textContent = 'L2 字幕嗅探 (0延迟)';
    sessionInfo.textContent = status.session.activeTrackLabel ?? '已嗅探外挂字幕';
  } else {
    modePill.textContent = '待机';
    sessionInfo.textContent = status.hasPrimaryVideo
      ? '已检测到主视频'
      : '未检测到视频（仍可抓音频）';
  }

  // Native tracks card (L1 / L2)
  if (status.availableTracks.length > 0) {
    nativeTrackCard.classList.remove('hidden');
    trackSelect.textContent = '';
    for (const track of status.availableTracks) {
      const opt = document.createElement('option');
      opt.value = track.id;
      const prefix =
        track.sourceType === 'L1_API'
          ? '[L1]'
          : track.sourceType === 'L2_SNIFF'
            ? '[L2嗅探]'
            : '[L2]';
      const countSuffix = track.cueCount ? ` · ${track.cueCount}句` : '';
      opt.textContent = `${prefix} ${track.label}${countSuffix}`;
      trackSelect.appendChild(opt);
    }

    const disableOpt = document.createElement('option');
    disableOpt.value = '__disable__';
    disableOpt.textContent = '停用原生字幕轨（切回手动/待机）';
    trackSelect.appendChild(disableOpt);

    trackSelect.value = status.activeTrackId ?? '__disable__';
    renderProgress(status.pretranslatedCount, status.totalTrackCues);
  } else {
    nativeTrackCard.classList.add('hidden');
  }

  mutePageToggle.checked = status.session.pageAudioMuted;
  mutePageToggle.disabled = !isLiveOnThisTab;

  policySelect.value = status.settings.bilingualPolicy;
  asrModelPill.textContent = `${status.settings.asr.model} (${status.settings.asr.engine})`;
  mtModelPill.textContent = status.settings.qualityMt.model;

  if (status.cacheStats && (status.cacheStats.hitCount > 0 || status.cacheStats.persistentEntries > 0)) {
    cacheStatsRow.classList.remove('hidden');
    const pct = Math.round(status.cacheStats.hitRate * 100);
    cacheStatsPill.textContent = `命中 ${pct}% (${status.cacheStats.hitCount}次 · ${status.cacheStats.persistentEntries}条)`;
  } else {
    cacheStatsRow.classList.add('hidden');
  }

  const buttons = displayModeGroup.querySelectorAll<HTMLButtonElement>('.seg-btn');
  buttons.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === status.settings.displayMode);
  });

  showError(status.session.lastError);
}

async function refresh(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab?.id ?? null;

  const statusResp = await rpc({
    type: 'GET_STATUS',
    tabId: currentTabId ?? undefined
  });
  if (statusResp.ok && 'status' in statusResp) {
    renderStatus(statusResp.status);
  }

  const healthResp = await rpc({ type: 'HEALTH_CHECK' });
  if (healthResp.ok && 'health' in healthResp) {
    if (healthResp.health.ok) {
      healthBadge.className = 'badge badge-ok';
      healthBadge.textContent = `oMLX 就绪 · ${healthResp.health.latencyMs}ms`;
    } else {
      healthBadge.className = 'badge badge-err';
      healthBadge.textContent = 'oMLX 未连接';
    }
  }
}

// Subscribe to live pre-translation progress updates while Popup is open
const uiPort = chrome.runtime.connect({ name: 'omnisub-ui' });
uiPort.onMessage.addListener((msg: { type: string; tabId?: number; session?: ActiveSessionState }) => {
  if (msg.type === 'SESSION_STATUS' && msg.session && msg.tabId === currentTabId) {
    if (
      msg.session.pretranslatedCount !== undefined &&
      msg.session.totalTrackCues !== undefined
    ) {
      renderProgress(msg.session.pretranslatedCount, msg.session.totalTrackCues);
    }
  }
});

toggleCaptureBtn.addEventListener('click', async () => {
  if (currentTabId === null) {
    showError('无法获取当前标签页');
    return;
  }

  toggleCaptureBtn.disabled = true;
  showError();
  try {
    const isLiveHere =
      currentStatus?.session.isCapturingAudio &&
      currentStatus?.session.activeTabId === currentTabId;

    if (isLiveHere) {
      await rpc({ type: 'STOP_LIVE_CAPTURE' });
    } else {
      const streamId = await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: currentTabId! }, (id) => {
          const err = chrome.runtime.lastError;
          if (err || !id) {
            reject(new Error(err?.message ?? '获取标签页音频捕获权限失败'));
            return;
          }
          resolve(id);
        });
      });

      const resp = await rpc({
        type: 'START_LIVE_CAPTURE',
        tabId: currentTabId,
        streamId
      });
      if (!resp.ok) {
        showError(resp.error);
      }
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    toggleCaptureBtn.disabled = false;
    await refresh();
  }
});

trackSelect.addEventListener('change', async () => {
  if (currentTabId === null) return;
  showError();
  const val = trackSelect.value;
  if (val === '__disable__') {
    await rpc({ type: 'DISABLE_NATIVE_TRACK', tabId: currentTabId });
  } else {
    const resp = await rpc({
      type: 'SELECT_SUBTITLE_TRACK',
      tabId: currentTabId,
      trackId: val
    });
    if (!resp.ok) {
      showError(resp.error);
    }
  }
  await refresh();
});

mutePageToggle.addEventListener('change', async () => {
  await rpc({ type: 'TOGGLE_MUTE_PAGE', muted: mutePageToggle.checked });
});

displayModeGroup.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.seg-btn');
  const mode = btn?.dataset.mode as DisplayMode | undefined;
  if (!mode) return;
  await rpc({ type: 'UPDATE_SETTINGS', patch: { displayMode: mode } });
  await refresh();
});

policySelect.addEventListener('change', async () => {
  await rpc({
    type: 'UPDATE_SETTINGS',
    patch: { bilingualPolicy: policySelect.value as BilingualPolicy }
  });
  await refresh();
});

openSidePanelBtn.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.windowId !== undefined && chrome.sidePanel?.open) {
    await chrome.sidePanel.open({ windowId: tab.windowId });
    window.close();
  }
});

openOptionsBtn.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
  window.close();
});

void refresh();
