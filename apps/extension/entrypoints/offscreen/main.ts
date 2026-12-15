import type {
  BgToOffscreenMessage,
  OffscreenToBgMessage,
  OmniSubSettings
} from '@omni-sub/protocol';
import {
  AsrProviderRegistry,
  ChromeLocalSpeechProvider,
  OmlxChunkedHttpProvider,
  OmlxRealtimeWsProvider,
  type AsrSession
} from '@omni-sub/providers-asr';

const registry = new AsrProviderRegistry()
  .register(new OmlxRealtimeWsProvider())
  .register(new OmlxChunkedHttpProvider())
  .register(new ChromeLocalSpeechProvider());

interface CaptureRuntime {
  tabId: number;
  stream: MediaStream;
  audioCtx: AudioContext;
  gainNode: GainNode;
  workletNode: AudioWorkletNode | null;
  asrSession: AsrSession;
  startedAt: number;
}

let active: CaptureRuntime | null = null;

function emitToBg(msg: OffscreenToBgMessage): void {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function stopActiveCapture(reason?: string): Promise<void> {
  const current = active;
  if (!current) return;
  active = null;

  try {
    await current.asrSession.stop();
  } catch {
    // ignore
  }
  try {
    current.workletNode?.disconnect();
  } catch {
    // ignore
  }
  try {
    await current.audioCtx.close();
  } catch {
    // ignore
  }
  for (const track of current.stream.getTracks()) {
    track.stop();
  }

  emitToBg({
    type: 'OFFSCREEN_CAPTURE_STOPPED',
    tabId: current.tabId,
    reason
  });
}

async function startCapture(
  tabId: number,
  streamId: string,
  settings: OmniSubSettings,
  mutePageAudio: boolean
): Promise<void> {
  if (active) {
    await stopActiveCapture();
  }

  // Redeem tabCapture streamId via getUserMedia in Offscreen Document (DOM-enabled context)
  const constraints = {
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  } as unknown as MediaStreamConstraints;

  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) {
    throw new Error('未能从目标标签页获取到音频轨');
  }

  const audioCtx = new AudioContext({ latencyHint: 'interactive' });
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }
  const sourceNode = audioCtx.createMediaStreamSource(stream);

  // Route captured audio back to speakers so user hears video normally (tabCapture mutes tab by default)
  const gainNode = audioCtx.createGain();
  gainNode.gain.value = mutePageAudio ? 0 : 1;
  sourceNode.connect(gainNode);
  gainNode.connect(audioCtx.destination);

  let provider =
    registry.get(settings.asr.engine) ?? registry.get('omlx-chunked-http')!;

  const mergedHotwords = Array.from(
    new Set([...(settings.asr.hotwords ?? []), ...Object.keys(settings.glossary ?? {})])
  );

  const startedAt = Date.now();
  let lastLevelEmit = 0;

  const sessionConfig = {
    baseUrl: settings.endpoint.baseUrl,
    apiKey: settings.endpoint.apiKey,
    model: settings.asr.model,
    languageHint: settings.asr.languageHint,
    sampleRate: 16000 as const,
    hotwords: mergedHotwords,
    vadRmsThreshold: settings.asr.vadRmsThreshold,
    vadSilenceMs: settings.asr.vadSilenceMs,
    maxChunkMs: settings.asr.maxChunkMs,
    audioTrack
  };

  const sessionCallbacks = {
    onPartial: (cueId: string, text: string, lang: OmniSubSettings['asr']['languageHint'], timestampMs: number) => {
      emitToBg({
        type: 'OFFSCREEN_ASR_PARTIAL',
        tabId,
        cueId,
        text,
        lang,
        timestampMs
      });
    },
    onFinal: (
      cueId: string,
      text: string,
      lang: OmniSubSettings['asr']['languageHint'],
      startMs: number,
      endMs: number
    ) => {
      emitToBg({
        type: 'OFFSCREEN_ASR_FINAL',
        tabId,
        cueId,
        text,
        lang,
        startMs,
        endMs
      });
    },
    onError: (err: Error, fatal: boolean) => {
      emitToBg({
        type: 'OFFSCREEN_ASR_ERROR',
        tabId,
        error: err.message,
        fatal
      });
      if (fatal) {
        void stopActiveCapture(err.message);
      }
    },
    onAudioLevel: (rms: number, isSpeech: boolean) => {
      const now = Date.now();
      if (now - lastLevelEmit >= 250) {
        lastLevelEmit = now;
        emitToBg({ type: 'OFFSCREEN_AUDIO_LEVEL', tabId, rms, isSpeech });
      }
    }
  };

  let asrSession: AsrSession;
  try {
    asrSession = await provider.startSession(sessionConfig, sessionCallbacks);
  } catch (primaryErr) {
    // Self-healing failover: if Realtime WS handshake fails, transparently fall back to HTTP chunked STT
    if (provider.id === 'omlx-realtime-ws') {
      const httpFallback = registry.get('omlx-chunked-http');
      if (httpFallback) {
        provider = httpFallback;
        emitToBg({
          type: 'OFFSCREEN_ASR_ERROR',
          tabId,
          error: 'Realtime WS 握手失败，已自动降级为智能分片 HTTP 引擎',
          fatal: false
        });
        asrSession = await provider.startSession(sessionConfig, sessionCallbacks);
      } else {
        throw primaryErr;
      }
    } else {
      // Clean up acquired stream & AudioContext before rethrowing so tab isn't stuck muted
      try {
        await audioCtx.close();
      } catch {
        // ignore
      }
      for (const t of stream.getTracks()) t.stop();
      throw primaryErr;
    }
  }

  let workletNode: AudioWorkletNode | null = null;
  if (provider.id !== 'chrome-local-speech') {
    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('/pcm-worklet.js'));
    workletNode = new AudioWorkletNode(audioCtx, 'pcm16-downsample-processor');
    workletNode.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      if (!active) return;
      const pcm16 = new Int16Array(ev.data);
      const elapsedMs = Date.now() - active.startedAt;
      active.asrSession.pushPcm16(pcm16, elapsedMs);
    };

    // Connect AudioWorklet through a zero-gain sink so Chromium's audio graph keeps pulling frames
    const silentSink = audioCtx.createGain();
    silentSink.gain.value = 0;
    sourceNode.connect(workletNode);
    workletNode.connect(silentSink);
    silentSink.connect(audioCtx.destination);
  }

  active = {
    tabId,
    stream,
    audioCtx,
    gainNode,
    workletNode,
    asrSession,
    startedAt
  };

  audioTrack.addEventListener('ended', () => {
    void stopActiveCapture('标签页音频流已结束');
  });

  emitToBg({
    type: 'OFFSCREEN_CAPTURE_STARTED',
    tabId,
    engine: provider.id
  });
}

chrome.runtime.onMessage.addListener((msg: BgToOffscreenMessage, _sender, sendResponse) => {
  if (msg.type === 'OFFSCREEN_START_CAPTURE') {
    startCapture(msg.tabId, msg.streamId, msg.settings, msg.mutePageAudio)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        const errorText = err instanceof Error ? err.message : String(err);
        emitToBg({
          type: 'OFFSCREEN_ASR_ERROR',
          tabId: msg.tabId,
          error: errorText,
          fatal: true
        });
        sendResponse({ ok: false, error: errorText });
      });
    return true;
  }

  if (msg.type === 'OFFSCREEN_STOP_CAPTURE') {
    stopActiveCapture()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'OFFSCREEN_SET_MUTE_PAGE') {
    if (active) {
      active.gainNode.gain.value = msg.muted ? 0 : 1;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_UPDATE_SETTINGS') {
    if (active && active.audioCtx.state === 'suspended') {
      void active.audioCtx.resume().catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

emitToBg({ type: 'OFFSCREEN_READY' });
