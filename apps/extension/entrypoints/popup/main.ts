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
const toggleVodLookaheadBtn = document.getElementById('toggleVodLookaheadBtn') as HTMLButtonElement;
const toggleVodLookaheadLabel = document.getElementById(
  'toggleVodLookaheadLabel'
) as HTMLSpanElement;
const errorBanner = document.getElementById('errorBanner') as HTMLDivElement;
const modePill = document.getElementById('modePill') as HTMLSpanElement;
const sessionInfo = document.getElementById('sessionInfo') as HTMLSpanElement;
const liveTimeShiftToggle = document.getElementById('liveTimeShiftToggle') as HTMLInputElement;
const liveTimeShiftLabel = document.getElementById('liveTimeShiftLabel') as HTMLSpanElement;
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

function renderSessionSummary(
  session: ActiveSessionState,
  opts: {
    isLiveOnThisTab: boolean;
    hasPrimaryVideo: boolean;
    transcriptCount: number;
    bufferedAheadSec: number;
    configuredShiftSec: number;
  }
): void {
  const leadSec = Math.max(0, Math.round(opts.bufferedAheadSec));
  const leadSuffix = leadSec > 0 ? ` · 缓冲 +${leadSec}s` : '';

  modePill.className = 'mode-pill';
  if (opts.isLiveOnThisTab) {
    modePill.classList.add('mode-l3');
    if (session.liveTimeShiftActive) {
      const shiftSec = session.liveTimeShiftSec ?? opts.configuredShiftSec;
      modePill.textContent = `L3 直播熟肉时移 (${shiftSec}s)`;
    } else {
      modePill.textContent = 'L3 实时音频';
    }
    sessionInfo.textContent = `已识别 ${opts.transcriptCount} 句`;
  } else if (session.mode === 'L3_VOD' || session.isVodLookaheadActive) {
    modePill.classList.add('mode-vod');
    const srcTag = session.vodLookaheadSource === 'hls' ? 'HLS' : 'MSE';
    modePill.textContent = `L3 点播超前熟肉 (${srcTag})`;
    const prog = session.vodLookaheadProgress;
    if (prog && prog.totalSegments > 0) {
      sessionInfo.textContent = `已缓冲 +${leadSec}s · 分片 ${prog.doneSegments}/${prog.totalSegments}`;
    } else {
      sessionInfo.textContent = `已缓冲 +${leadSec}s · ${opts.transcriptCount} 句`;
    }
  } else if (session.mode === 'L1') {
    modePill.classList.add('mode-l1');
    modePill.textContent = 'L1 原生直采 (0延迟)';
    sessionInfo.textContent = `${session.activeTrackLabel ?? '已挂载原生字幕'}${leadSuffix}`;
  } else if (session.mode === 'L2') {
    modePill.classList.add('mode-l2');
    modePill.textContent = 'L2 字幕嗅探 (0延迟)';
    sessionInfo.textContent = `${session.activeTrackLabel ?? '已嗅探外挂字幕'}${leadSuffix}`;
  } else {
    modePill.textContent = '待机';
    sessionInfo.textContent = opts.hasPrimaryVideo
      ? '已检测到主视频'
      : '未检测到视频（仍可抓音频）';
  }
}

function renderStatus(status: UiStatusResponse): void {
  currentStatus = status;
  const isLiveOnThisTab =
    status.session.isCapturingAudio && status.session.activeTabId === currentTabId;
  const isVodActive = Boolean(
    status.session.mode === 'L3_VOD' || status.session.isVodLookaheadActive
  );
  const hasNativeTrackActive = status.session.mode === 'L1' || status.session.mode === 'L2';

  toggleCaptureBtn.classList.toggle('active', isLiveOnThisTab);
  toggleCaptureLabel.textContent = isLiveOnThisTab
    ? '停止 L3 实时音频识别'
    : '开启 L3 实时音频识别 (无字幕兜底)';

  const showVodBtn =
    isVodActive ||
    (Boolean(status.hasVodMediaStream || status.hasPrimaryVideo) &&
      !hasNativeTrackActive &&
      !isLiveOnThisTab);
  toggleVodLookaheadBtn.classList.toggle('hidden', !showVodBtn);
  toggleVodLookaheadBtn.classList.toggle('active', isVodActive);
  toggleVodLookaheadLabel.textContent = isVodActive
    ? '停止点播音轨超前熟肉'
    : '开启点播音轨超前熟肉 (不延画面)';

  renderSessionSummary(status.session, {
    isLiveOnThisTab,
    hasPrimaryVideo: status.hasPrimaryVideo,
    transcriptCount: status.transcriptCount,
    bufferedAheadSec: status.bufferedAheadSec ?? status.session.bufferedAheadSec ?? 0,
    configuredShiftSec: status.settings.subbedSync.liveTimeShiftSec
  });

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

  liveTimeShiftToggle.checked = status.settings.subbedSync.enableLiveTimeShift;
  liveTimeShiftLabel.textContent = `直播熟肉时移同步 (延迟 ${status.settings.subbedSync.liveTimeShiftSec}s，声画字对齐)`;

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

// Subscribe to live pre-translation & VOD look-ahead progress updates while Popup is open
const uiPort = chrome.runtime.connect({ name: 'omnisub-ui' });
uiPort.onMessage.addListener((msg: { type: string; tabId?: number; session?: ActiveSessionState }) => {
  if (msg.type === 'SESSION_STATUS' && msg.session && msg.tabId === currentTabId) {
    if (
      msg.session.pretranslatedCount !== undefined &&
      msg.session.totalTrackCues !== undefined
    ) {
      renderProgress(msg.session.pretranslatedCount, msg.session.totalTrackCues);
    }
    if (currentStatus) {
      const isLiveOnThisTab =
        msg.session.isCapturingAudio && msg.session.activeTabId === currentTabId;
      renderSessionSummary(msg.session, {
        isLiveOnThisTab,
        hasPrimaryVideo: currentStatus.hasPrimaryVideo,
        transcriptCount: currentStatus.transcriptCount,
        bufferedAheadSec:
          msg.session.bufferedAheadSec ?? currentStatus.bufferedAheadSec ?? 0,
        configuredShiftSec: currentStatus.settings.subbedSync.liveTimeShiftSec
      });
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

toggleVodLookaheadBtn.addEventListener('click', async () => {
  if (currentTabId === null) {
    showError('无法获取当前标签页');
    return;
  }

  toggleVodLookaheadBtn.disabled = true;
  showError();
  try {
    const isVodActive = Boolean(
      currentStatus?.session.mode === 'L3_VOD' || currentStatus?.session.isVodLookaheadActive
    );
    const resp = isVodActive
      ? await rpc({ type: 'STOP_VOD_LOOKAHEAD', tabId: currentTabId })
      : await rpc({ type: 'START_VOD_LOOKAHEAD', tabId: currentTabId });
    if (!resp.ok) {
      showError(resp.error);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    toggleVodLookaheadBtn.disabled = false;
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

liveTimeShiftToggle.addEventListener('change', async () => {
  if (!currentStatus) return;
  liveTimeShiftToggle.disabled = true;
  try {
    await rpc({
      type: 'UPDATE_SETTINGS',
      patch: {
        subbedSync: {
          ...currentStatus.settings.subbedSync,
          enableLiveTimeShift: liveTimeShiftToggle.checked
        }
      }
    });
  } finally {
    liveTimeShiftToggle.disabled = false;
    await refresh();
  }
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
