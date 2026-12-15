import { extractBilibiliTracks, extractYouTubeTracks } from '@omni-sub/adapters-site';
import type { CaptionTrackInfo } from '@omni-sub/protocol';

type MainHookPayload =
  | {
      source: 'omnisub-main-hook';
      type: 'L1_TRACKS_DISCOVERED';
      platform: 'youtube' | 'bilibili';
      videoKey: string;
      tracks: CaptionTrackInfo[];
    }
  | {
      source: 'omnisub-main-hook';
      type: 'L1_SUBTITLE_PAYLOAD';
      platform: 'youtube' | 'bilibili';
      videoKey: string;
      trackId: string;
      language: string;
      format: 'yt-json3' | 'yt-xml' | 'bili-json' | 'vtt';
      rawBody: string;
      url: string;
    };

interface BridgeRequestMessage {
  source?: string;
  type?: string;
  platform?: 'youtube' | 'bilibili';
  videoKey?: string;
  trackId?: string;
  language?: string;
  url?: string;
}

const MAX_REPLAY_BUFFER = 8;

function detectFormatFromBody(
  body: string,
  platform: 'youtube' | 'bilibili'
): 'yt-json3' | 'yt-xml' | 'bili-json' | 'vtt' {
  const trimmed = body.trimStart();
  if (platform === 'bilibili') {
    return trimmed.startsWith('WEBVTT') ? 'vtt' : 'bili-json';
  }
  if (trimmed.startsWith('{')) return 'yt-json3';
  if (trimmed.startsWith('WEBVTT')) return 'vtt';
  return 'yt-xml';
}

function isAllowedL1FetchHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl, location.href);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return /(?:^|\.)(?:youtube\.com|hdslb\.com|bilibili\.com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export default defineContentScript({
  matches: [
    '*://*.youtube.com/*',
    '*://youtube.com/*',
    '*://*.bilibili.com/*',
    '*://bilibili.com/*'
  ],
  world: 'MAIN',
  runAt: 'document_start',
  allFrames: true,

  main() {
    const win = window as unknown as Record<string, unknown>;
    if (win.__OMNISUB_MAIN_HOOK_INSTALLED__) return;
    win.__OMNISUB_MAIN_HOOK_INSTALLED__ = true;

    const host = location.hostname.toLowerCase();
    const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com');
    const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
    if (!isYouTube && !isBilibili) return;

    const replayMap = new Map<string, MainHookPayload>();
    let lastYtVideoId = '';
    let lastBiliVideoKey = '';

    const emit = (dedupeKey: string, payload: MainHookPayload): void => {
      replayMap.delete(dedupeKey);
      replayMap.set(dedupeKey, payload);
      if (replayMap.size > MAX_REPLAY_BUFFER) {
        const oldestKey = replayMap.keys().next().value;
        if (oldestKey !== undefined) replayMap.delete(oldestKey);
      }
      try {
        window.postMessage(payload, '*');
      } catch {
        // Ignore postMessage failure in restricted frames
      }
    };

    const emitYouTubePlayerTracks = (playerResponse: unknown): void => {
      try {
        const { videoId, tracks } = extractYouTubeTracks(playerResponse);
        if (!videoId || tracks.length === 0) return;
        lastYtVideoId = videoId;
        emit(`tracks:yt:${videoId}`, {
          source: 'omnisub-main-hook',
          type: 'L1_TRACKS_DISCOVERED',
          platform: 'youtube',
          videoKey: videoId,
          tracks
        });
      } catch {
        // Non-destructive: ignore malformed payloads
      }
    };

    const emitBilibiliPlayerTracks = (wbiResponse: unknown): void => {
      try {
        const { videoKey, tracks } = extractBilibiliTracks(wbiResponse);
        if (!videoKey || videoKey === ':' || tracks.length === 0) return;
        lastBiliVideoKey = videoKey;
        emit(`tracks:bili:${videoKey}`, {
          source: 'omnisub-main-hook',
          type: 'L1_TRACKS_DISCOVERED',
          platform: 'bilibili',
          videoKey,
          tracks
        });
      } catch {
        // Ignore malformed payloads
      }
    };

    const inspectResponseText = (rawUrl: string, text: string): void => {
      if (!text || !text.trim()) return;
      try {
        const urlObj = new URL(rawUrl, location.href);
        const fullUrl = urlObj.toString();

        if (isYouTube) {
          if (/\/youtubei\/v1\/player\b/i.test(urlObj.pathname)) {
            emitYouTubePlayerTracks(JSON.parse(text));
            return;
          }
          if (/\/api\/timedtext\b/i.test(urlObj.pathname)) {
            const videoId =
              urlObj.searchParams.get('v') ||
              new URLSearchParams(location.search).get('v') ||
              lastYtVideoId ||
              'yt';
            const lang =
              urlObj.searchParams.get('tlang') ||
              urlObj.searchParams.get('lang') ||
              'auto';
            const kind = urlObj.searchParams.get('kind') || '';
            const vss = `${kind === 'asr' ? 'a.' : ''}${lang}`;
            const trackId = `yt:${videoId}:${vss}`;
            emit(`payload:${trackId}`, {
              source: 'omnisub-main-hook',
              type: 'L1_SUBTITLE_PAYLOAD',
              platform: 'youtube',
              videoKey: videoId,
              trackId,
              language: lang,
              format: detectFormatFromBody(text, 'youtube'),
              rawBody: text,
              url: fullUrl
            });
            return;
          }
        }

        if (isBilibili) {
          if (/\/x\/player\/(?:wbi\/)?v2\b/i.test(urlObj.pathname)) {
            emitBilibiliPlayerTracks(JSON.parse(text));
            return;
          }
          if (/aisubtitle\.hdslb\.com/i.test(urlObj.hostname) || /\/bfs\/subtitle\//i.test(urlObj.pathname)) {
            const videoKey = lastBiliVideoKey || location.pathname;
            const trackId = `bili:${videoKey}:${urlObj.pathname.split('/').pop() ?? 'sub'}`;
            emit(`payload:${trackId}`, {
              source: 'omnisub-main-hook',
              type: 'L1_SUBTITLE_PAYLOAD',
              platform: 'bilibili',
              videoKey,
              trackId,
              language: 'auto',
              format: detectFormatFromBody(text, 'bilibili'),
              rawBody: text,
              url: fullUrl
            });
          }
        }
      } catch {
        // Non-destructive guard
      }
    };

    const shouldInspectUrl = (rawUrl: string): boolean => {
      if (!rawUrl) return false;
      if (isYouTube) {
        return /\/youtubei\/v1\/player\b|\/api\/timedtext\b/i.test(rawUrl);
      }
      if (isBilibili) {
        return /\/x\/player\/(?:wbi\/)?v2\b|aisubtitle\.hdslb\.com|\/bfs\/subtitle\//i.test(rawUrl);
      }
      return false;
    };

    // 1. Non-destructive fetch wrapper (never blocks or alters host page response)
    const origFetch = window.fetch.bind(window);
    window.fetch = function omniSubFetch(
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;

      const promise = origFetch(input, init);
      if (shouldInspectUrl(urlStr)) {
        promise
          .then((resp) => {
            if (!resp.ok) return;
            return resp
              .clone()
              .text()
              .then((text) => inspectResponseText(urlStr, text))
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };

    // 2. Non-destructive XMLHttpRequest wrapper
    const xhrUrls = new WeakMap<XMLHttpRequest, string>();
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function omniSubXhrOpen(
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null
    ): void {
      try {
        xhrUrls.set(this, typeof url === 'string' ? url : url.href);
      } catch {
        // ignore
      }
      if (arguments.length <= 2) {
        return origOpen.call(this, method, url, true);
      }
      return origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
    };

    XMLHttpRequest.prototype.send = function omniSubXhrSend(
      body?: Document | XMLHttpRequestBodyInit | null
    ): void {
      const urlStr = xhrUrls.get(this) ?? '';
      if (shouldInspectUrl(urlStr)) {
        this.addEventListener(
          'load',
          () => {
            try {
              if (this.status < 200 || this.status >= 300) return;
              if (this.responseType === '' || this.responseType === 'text') {
                inspectResponseText(urlStr, this.responseText);
              } else if (this.responseType === 'json' && this.response) {
                inspectResponseText(urlStr, JSON.stringify(this.response));
              }
            } catch {
              // ignore
            }
          },
          { once: true }
        );
      }
      return origSend.call(this, body ?? null);
    };

    // 3. Initial & SPA YouTube playerResponse inspection
    const scanInitialYouTubeState = (): void => {
      if (!isYouTube) return;
      try {
        const initial = win.ytInitialPlayerResponse;
        if (initial) {
          emitYouTubePlayerTracks(initial);
        }
        // Also inspect active YouTube movie_player API if present (handles SPA navigation)
        const playerEl = document.getElementById('movie_player') as
          | { getPlayerResponse?: () => unknown }
          | null;
        if (playerEl && typeof playerEl.getPlayerResponse === 'function') {
          const liveResp = playerEl.getPlayerResponse();
          if (liveResp) emitYouTubePlayerTracks(liveResp);
        }
      } catch {
        // ignore
      }
    };

    if (isYouTube) {
      window.addEventListener('DOMContentLoaded', scanInitialYouTubeState);
      window.addEventListener('yt-navigate-finish', () => {
        setTimeout(scanInitialYouTubeState, 250);
        setTimeout(scanInitialYouTubeState, 1200);
      });
      setTimeout(scanInitialYouTubeState, 500);
      setTimeout(scanInitialYouTubeState, 1800);
    }

    // 4. Bridge handshake: replay buffered L1 payloads once ISOLATED content.ts attaches,
    //    and optionally proxy same-origin/cookie-authenticated L1 subtitle fetches on fallback.
    window.addEventListener('message', (ev: MessageEvent) => {
      if (ev.source !== window) return;
      const data = ev.data as BridgeRequestMessage | null;
      if (!data || data.source !== 'omnisub-content-bridge') return;

      if (data.type === 'REQUEST_REPLAY') {
        scanInitialYouTubeState();
        for (const msg of replayMap.values()) {
          try {
            window.postMessage(msg, '*');
          } catch {
            // ignore
          }
        }
        return;
      }

      if (
        data.type === 'FETCH_L1_SUBTITLE' &&
        data.url &&
        data.platform &&
        data.trackId &&
        isAllowedL1FetchHost(data.url)
      ) {
        const targetUrl = data.url;
        const platform = data.platform;
        const videoKey = data.videoKey ?? '';
        const trackId = data.trackId;
        const language = data.language ?? 'auto';
        origFetch(targetUrl, {
          credentials: platform === 'youtube' ? 'include' : 'omit'
        })
          .then((resp) => (resp.ok ? resp.text() : ''))
          .then((rawBody) => {
            if (!rawBody || !rawBody.trim()) return;
            emit(`payload:${trackId}`, {
              source: 'omnisub-main-hook',
              type: 'L1_SUBTITLE_PAYLOAD',
              platform,
              videoKey,
              trackId,
              language,
              format: detectFormatFromBody(rawBody, platform),
              rawBody,
              url: targetUrl
            });
          })
          .catch(() => {});
      }
    });
  }
});
