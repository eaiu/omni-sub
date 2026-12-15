import {
  DEFAULT_SETTINGS,
  type ActiveSessionState,
  type BgToContentMessage,
  type ContentToBgMessage,
  type OmniSubSettings,
  type SubtitleCue
} from '@omni-sub/protocol';
import { TimelineStore } from '@omni-sub/core';
import { Html5TrackAdapter } from '@omni-sub/adapters-site';
import {
  DocumentPipOverlay,
  FrameSyncController,
  FrameVideoTracker,
  PopoverSubtitleOverlay,
  VideoTimeShiftEngine,
  type LocalVideoSnapshot
} from '@omni-sub/renderer';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  runAt: 'document_idle',

  main() {
    let settings: OmniSubSettings = { ...DEFAULT_SETTINGS };
    let port: chrome.runtime.Port | null = null;
    let isPrimaryFrame = false;
    let isLiveCapturing = false;
    let activeMode: ActiveSessionState['mode'] = 'idle';
    let currentVideoSnap: LocalVideoSnapshot | null = null;
    let latestLiveCue: SubtitleCue | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
    let l2Unsubscribe: (() => void) | null = null;
    let videoTimeCleanup: (() => void) | null = null;

    // Subbed-Sync Buffer Lock state
    let pausedByBufferLock = false;
    let bufferLockSafetyTimer: ReturnType<typeof setTimeout> | null = null;

    // Buffer MAIN-world messages arriving before Port connects
    const pendingMainMessages: ContentToBgMessage[] = [];

    const timeline = new TimelineStore(10_000, 4_000);
    const l2Adapter = new Html5TrackAdapter();
    const docPip = new DocumentPipOverlay();
    const timeShift = new VideoTimeShiftEngine();

    const releaseBufferLock = (notifySkipped = false): void => {
      if (bufferLockSafetyTimer) {
        clearTimeout(bufferLockSafetyTimer);
        bufferLockSafetyTimer = null;
      }
      overlay.setStatusPill(null, false);
      if (pausedByBufferLock) {
        pausedByBufferLock = false;
        const v = currentVideoSnap?.video;
        if (v && v.isConnected && v.paused) {
          void v.play().catch(() => {});
        }
      }
      if (notifySkipped) {
        postToBg({ type: 'BUFFER_LOCK_SKIPPED' });
      }
    };

    const overlay = new PopoverSubtitleOverlay(settings.overlayStyle, {
      onPositionYChange: (percent) => {
        settings = {
          ...settings,
          overlayStyle: { ...settings.overlayStyle, positionYPercent: percent }
        };
        chrome.runtime
          .sendMessage({
            type: 'UPDATE_SETTINGS',
            patch: { overlayStyle: settings.overlayStyle }
          })
          .catch(() => {});
      },
      onSkipStatus: () => {
        releaseBufferLock(true);
      }
    });

    const frameSync = new FrameSyncController(timeline, (cue) => {
      // During live L3 audio capture, cues render on CUE_UPSERT (realtime) or VideoTimeShiftEngine clock
      if (isLiveCapturing) return;
      overlay.renderCue(cue);
      docPip.renderCue(cue);
    });

    const postToBg = (msg: ContentToBgMessage): void => {
      if (!port) {
        if (msg.type === 'L1_TRACKS_DISCOVERED' || msg.type === 'L1_SUBTITLE_PAYLOAD') {
          if (pendingMainMessages.length < 12) {
            pendingMainMessages.push(msg);
          }
        }
        return;
      }
      try {
        port.postMessage(msg);
      } catch {
        // Reconnect handled by onDisconnect
      }
    };

    const attachVideoTimeSync = (video: HTMLVideoElement): void => {
      videoTimeCleanup?.();
      let lastSentAt = 0;

      const sendTime = (seeking: boolean): void => {
        const now = Date.now();
        if (!seeking && now - lastSentAt < 1800) return;
        lastSentAt = now;
        postToBg({
          type: 'VIDEO_TIME_UPDATE',
          currentTimeMs: Math.round((video.currentTime || 0) * 1000),
          seeking
        });
      };

      const onTimeUpdate = () => sendTime(false);
      const onSeeked = () => sendTime(true);
      const onPlay = () => {
        if (pausedByBufferLock) {
          // User manually pressed play -> honor user intent and skip buffer lock
          pausedByBufferLock = false;
          releaseBufferLock(true);
        }
        sendTime(true);
      };

      video.addEventListener('timeupdate', onTimeUpdate);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('play', onPlay);

      // Immediately notify Background of initial playback position (e.g., YouTube ?t=600)
      sendTime(true);

      videoTimeCleanup = () => {
        video.removeEventListener('timeupdate', onTimeUpdate);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('play', onPlay);
      };
    };

    const attachL2TracksIfEnabled = (video: HTMLVideoElement): void => {
      l2Unsubscribe?.();
      l2Unsubscribe = null;
      if (!settings.preferNativeTracks) return;

      const tracks = l2Adapter.probeTracks(video);
      if (tracks.length > 0) {
        postToBg({ type: 'L2_TRACKS_DETECTED', tracks });
      }

      // Primary L2 path: extract full track upfront into LookaheadPretranslator (0ms pre-translated!)
      const stopFull = l2Adapter.observeFullTracks(video, (track, cues) => {
        if (isLiveCapturing || activeMode === 'L1') return;
        postToBg({
          type: 'L2_FULL_TRACK_LOADED',
          track,
          cues: cues.map((c) => ({
            id: c.id,
            startMs: c.startMs,
            endMs: c.endMs,
            sourceText: c.sourceText,
            sourceLang: c.sourceLang
          }))
        });
      });

      // Fallback L2 path: reactive cuechange if a track populates cues only at playback time
      const stopLive = l2Adapter.subscribe(video, (seed) => {
        if (isLiveCapturing || activeMode === 'L1') return;
        postToBg({
          type: 'L2_CUE_DETECTED',
          cue: {
            id: seed.id,
            revision: 1,
            stage: 'interim',
            startMs: seed.startMs,
            endMs: seed.endMs,
            sourceLang: seed.sourceLang,
            sourceText: seed.sourceText,
            sourceType: seed.sourceType
          }
        });
      });

      l2Unsubscribe = () => {
        stopFull();
        stopLive();
      };
    };

    const syncMountState = (): void => {
      const video = currentVideoSnap?.video ?? null;
      if (isPrimaryFrame && video && video.isConnected) {
        overlay.mount(video);
        frameSync.attach(video);
        attachVideoTimeSync(video);
        attachL2TracksIfEnabled(video);
        frameSync.notifyTimelineUpdated();
      } else if (isLiveCapturing && window === window.top) {
        videoTimeCleanup?.();
        videoTimeCleanup = null;
        l2Unsubscribe?.();
        l2Unsubscribe = null;
        frameSync.detach();
        overlay.mountViewport();
      } else {
        releaseBufferLock(false);
        timeShift.stop();
        videoTimeCleanup?.();
        videoTimeCleanup = null;
        l2Unsubscribe?.();
        l2Unsubscribe = null;
        frameSync.detach();
        overlay.unmount();
      }
    };

    // Bridge from MAIN-world hooks (L1 YouTube/Bilibili + L3-VOD MSE Audio Tap) -> Background SW
    const onWindowMessage = (ev: MessageEvent): void => {
      if (ev.source !== window) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data) return;

      if (data.source === 'omnisub-mse-hook' && data.type === 'MSE_AUDIO_SEGMENT') {
        if (typeof data.dataBase64 === 'string' && typeof data.mimeType === 'string') {
          postToBg({
            type: 'MSE_AUDIO_SEGMENT',
            mimeType: data.mimeType,
            startMs: Number(data.startMs) || 0,
            endMs: Number(data.endMs) || 0,
            isInit: Boolean(data.isInit),
            dataBase64: data.dataBase64
          });
        }
        return;
      }

      if (data.source !== 'omnisub-main-hook') return;

      if (
        data.type === 'L1_TRACKS_DISCOVERED' &&
        (data.platform === 'youtube' || data.platform === 'bilibili') &&
        typeof data.videoKey === 'string' &&
        Array.isArray(data.tracks)
      ) {
        postToBg({
          type: 'L1_TRACKS_DISCOVERED',
          platform: data.platform,
          videoKey: data.videoKey,
          tracks: data.tracks
        });
        return;
      }

      if (
        data.type === 'L1_SUBTITLE_PAYLOAD' &&
        (data.platform === 'youtube' || data.platform === 'bilibili') &&
        typeof data.rawBody === 'string' &&
        typeof data.trackId === 'string'
      ) {
        postToBg({
          type: 'L1_SUBTITLE_PAYLOAD',
          platform: data.platform,
          videoKey: String(data.videoKey ?? ''),
          trackId: data.trackId,
          language: String(data.language ?? 'auto'),
          format: data.format as 'yt-json3' | 'yt-xml' | 'bili-json' | 'vtt',
          rawBody: data.rawBody,
          url: String(data.url ?? '')
        });
      }
    };
    window.addEventListener('message', onWindowMessage);

    const requestMainHookReplay = (): void => {
      try {
        window.postMessage(
          { source: 'omnisub-content-bridge', type: 'REQUEST_REPLAY' },
          '*'
        );
      } catch {
        // ignore
      }
    };

    const connectPort = (): void => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }

      try {
        port = chrome.runtime.connect({ name: 'omnisub-content' });
      } catch {
        // Extension context invalidated after reload
        return;
      }

      postToBg({
        type: 'CONTENT_READY',
        pageUrl: location.href,
        isTopFrame: window === window.top
      });

      while (pendingMainMessages.length > 0) {
        const queued = pendingMainMessages.shift()!;
        postToBg(queued);
      }
      requestMainHookReplay();

      if (currentVideoSnap) {
        postToBg({ type: 'VIDEO_STATE_UPDATE', candidate: currentVideoSnap.candidate });
      }

      port.onMessage.addListener((msg: BgToContentMessage) => {
        switch (msg.type) {
          case 'ELECTION_STATUS':
            isPrimaryFrame = msg.isPrimaryFrame;
            syncMountState();
            break;

          case 'SETTINGS_UPDATED':
            settings = msg.settings;
            overlay.updateSettings(settings.displayMode, settings.overlayStyle);
            docPip.setDisplayMode(settings.displayMode);
            if (isPrimaryFrame && currentVideoSnap?.video) {
              attachL2TracksIfEnabled(currentVideoSnap.video);
            }
            break;

          case 'SESSION_STATUS': {
            const prevLive = isLiveCapturing;
            isLiveCapturing = msg.session.isCapturingAudio;
            activeMode = msg.session.mode;
            if (!isLiveCapturing && timeShift.isActive()) {
              timeShift.stop();
              overlay.setStatusPill(null, false);
            }
            if (prevLive !== isLiveCapturing && !currentVideoSnap?.video) {
              syncMountState();
            }
            break;
          }

          case 'BUFFER_LOCK_STATE': {
            const video = currentVideoSnap?.video;
            if (!msg.active || !video || !video.isConnected || isLiveCapturing) {
              releaseBufferLock(false);
              break;
            }
            const progressLabel = msg.totalCues > 0
              ? `${msg.label ?? '熟肉缓冲中'} ${msg.readyCues}/${msg.totalCues} 句 · 点击跳过`
              : `${msg.label ?? '熟肉缓冲中'}... · 点击跳过`;
            overlay.setStatusPill(progressLabel, true);

            if (!video.paused && !pausedByBufferLock) {
              pausedByBufferLock = true;
              video.pause();
            }
            if (bufferLockSafetyTimer) clearTimeout(bufferLockSafetyTimer);
            bufferLockSafetyTimer = setTimeout(() => {
              releaseBufferLock(true);
            }, Math.max(1500, Math.min(12_000, msg.timeoutMs ?? 4500)));
            break;
          }

          case 'SET_MSE_TAP_ENABLED':
            try {
              window.postMessage(
                {
                  source: 'omnisub-content-bridge',
                  type: 'SET_MSE_TAP_ENABLED',
                  enabled: msg.enabled
                },
                '*'
              );
            } catch {
              // ignore
            }
            break;

          case 'CONFIGURE_LIVE_TIMESHIFT': {
            if (!msg.enabled) {
              timeShift.stop();
              overlay.setStatusPill(null, false);
              postToBg({ type: 'LIVE_TIMESHIFT_STATUS', active: false, delaySec: 0 });
              break;
            }
            const video = currentVideoSnap?.video;
            if (!video || !video.isConnected) {
              postToBg({
                type: 'LIVE_TIMESHIFT_STATUS',
                active: false,
                delaySec: 0,
                reason: '未找到视频元素，已使用实时模式'
              });
              break;
            }
            let lastTimeShiftCueId: string | null = null;
            let lastTimeShiftCueRev = -1;
            void timeShift
              .start(video, {
                delaySec: msg.delaySec,
                captureStartedAtMs: msg.captureStartedAtMs,
                onWarmupProgress: (remSec) => {
                  overlay.setStatusPill(
                    `直播熟肉时移缓冲中 · 剩余 ${remSec.toFixed(1)}s`,
                    false
                  );
                },
                onDelayedClock: (displayClockMs) => {
                  overlay.setStatusPill(null, false);
                  const cue = timeline.findActiveCueAt(displayClockMs) ?? null;
                  const cueId = cue?.id ?? null;
                  const cueRev = cue?.revision ?? -1;
                  if (cueId !== lastTimeShiftCueId || cueRev !== lastTimeShiftCueRev) {
                    lastTimeShiftCueId = cueId;
                    lastTimeShiftCueRev = cueRev;
                    overlay.renderCue(cue);
                    docPip.renderCue(cue);
                  }
                },
                onFallback: (reason) => {
                  overlay.setStatusPill(null, false);
                  postToBg({
                    type: 'LIVE_TIMESHIFT_STATUS',
                    active: false,
                    delaySec: 0,
                    reason
                  });
                }
              })
              .then((started) => {
                if (started) {
                  postToBg({
                    type: 'LIVE_TIMESHIFT_STATUS',
                    active: true,
                    delaySec: msg.delaySec
                  });
                }
              });
            break;
          }

          case 'CUE_BATCH_SYNC':
            timeline.clear();
            for (const cue of msg.cues) {
              timeline.upsert(cue);
            }
            if (isPrimaryFrame && currentVideoSnap?.video) {
              frameSync.notifyTimelineUpdated();
            }
            break;

          case 'CUE_UPSERT':
            timeline.upsert(msg.cue);
            latestLiveCue = msg.cue;
            if (isLiveCapturing) {
              // When Live Time-Shift is active, VideoTimeShiftEngine's delayed clock renders finalized cues!
              if (timeShift.isActive()) break;
              if (currentVideoSnap?.video && currentVideoSnap.video.isConnected) {
                overlay.mount(currentVideoSnap.video);
              } else if (window === window.top) {
                overlay.mountViewport();
              }
              overlay.renderCue(msg.cue);
              docPip.renderCue(msg.cue);
            } else if (isPrimaryFrame || window === window.top) {
              if (!currentVideoSnap?.video) {
                if (window === window.top) overlay.mountViewport();
                overlay.renderCue(msg.cue);
                docPip.renderCue(msg.cue);
              } else {
                frameSync.notifyTimelineUpdated();
              }
            }
            break;

          case 'CUE_CLEAR':
            timeline.clear();
            latestLiveCue = null;
            overlay.renderCue(null);
            docPip.renderCue(null);
            break;

          case 'COMMAND_OPEN_PIP':
            void docPip.open(latestLiveCue).catch(() => {});
            break;

          case 'COMMAND_SEEK_VIDEO':
            if (currentVideoSnap?.video) {
              currentVideoSnap.video.currentTime = Math.max(0, msg.timeMs / 1000);
            }
            break;

          case 'COMMAND_FETCH_L1_TRACK':
            try {
              window.postMessage(
                {
                  source: 'omnisub-content-bridge',
                  type: 'FETCH_L1_SUBTITLE',
                  platform: msg.platform,
                  videoKey: msg.videoKey,
                  trackId: msg.trackId,
                  language: msg.language,
                  url: msg.url
                },
                '*'
              );
            } catch {
              // ignore
            }
            break;

          default:
            break;
        }
      });

      // Keep MV3 Service Worker timer warm while video is active; gracefully reconnect before 5-min limit
      const connectedAt = Date.now();
      keepAliveTimer = setInterval(() => {
        if (Date.now() - connectedAt > 275_000) {
          try {
            port?.disconnect();
          } catch {
            // ignore
          }
          connectPort();
          return;
        }
        if (isPrimaryFrame && currentVideoSnap?.candidate.playing) {
          postToBg({ type: 'PING', ts: Date.now() });
        }
      }, 24_000);

      port.onDisconnect.addListener(() => {
        port = null;
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        reconnectTimer = setTimeout(() => connectPort(), 1200);
      });
    };

    const tracker = new FrameVideoTracker((snap) => {
      const prevVideo = currentVideoSnap?.video ?? null;
      currentVideoSnap = snap;
      if (snap) {
        postToBg({ type: 'VIDEO_STATE_UPDATE', candidate: snap.candidate });
      } else {
        postToBg({ type: 'VIDEO_REMOVED', videoId: '' });
      }
      if (prevVideo !== (snap?.video ?? null)) {
        syncMountState();
      }
    });

    connectPort();
    tracker.start();

    window.addEventListener('beforeunload', () => {
      releaseBufferLock(false);
      timeShift.stop();
      window.removeEventListener('message', onWindowMessage);
      videoTimeCleanup?.();
      tracker.stop();
      frameSync.detach();
      overlay.unmount();
      docPip.close();
      l2Unsubscribe?.();
    });
  }
});
