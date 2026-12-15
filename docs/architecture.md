# Architecture Overview

OmniSub is structured as a decoupled pnpm TypeScript monorepo built for Chromium Manifest V3.

## Pipeline Hierarchy (L1 → L2 → L3)

1. **L1 Platform Native Interception (0 ms latency)**
   - `apps/extension/entrypoints/main-hook.content.ts` runs in `world: "MAIN"` at `document_start`.
   - Non-destructively observes YouTube (`ytInitialPlayerResponse`, `/youtubei/v1/player`, `/api/timedtext`) and Bilibili (`/x/player/wbi/v2`, `aisubtitle.hdslb.com`) without blocking host requests.
   - Replays buffered payloads once the isolated content script connects, eliminating startup races.
2. **L2 Universal Subtitle Sniffing (0 ms latency)**
   - Background Service Worker registers read-only `chrome.webRequest.onCompleted` listeners to detect `.vtt`, `.srt`, and HLS subtitle `.m3u8` playlists across websites and iframes.
   - Complemented by `Html5TrackAdapter` for DOM `<track>` elements.
3. **Look-ahead Pre-Translation (`@omni-sub/core`)**
   - `LookaheadPretranslator` maintains a sliding `[t - 3s, t + lookaheadSec]` window synced to `<video>` playback.
   - Uses bounded concurrency (default 3) to leverage `oMLX` continuous batching and prefix KV cache.
   - Aborts out-of-window tasks immediately on seek via `AbortController` and prioritizes the destination timestamp.
4. **L3 Live Audio Fallback**
   - For streams or embedded players without native tracks (e.g., Kick live/VOD), `chrome.tabCapture` streams tab audio into an Offscreen Document running an `AudioWorklet` (`16kHz` mono `Int16` PCM).
   - Streams directly to local `oMLX` Realtime WebSocket (`/v1/audio/transcriptions/realtime`) or VAD Chunked HTTP (`/v1/audio/transcriptions`), with Chrome 139+ local speech fallback.
   - `DualTrackScheduler` combines optional fast drafts (Chrome 138+ Translator API) with context-aware quality SSE refinement.

## Chrome MV3 & Local Network Access (LNA) Compliance

- Content Scripts **never** contact `127.0.0.1` / `localhost` directly (avoiding Chrome 142–147+ LNA host-origin blocks).
- All local `oMLX` HTTP/WebSocket traffic runs inside the Background Service Worker and Offscreen Document.

## Workspace Packages

| Package | Responsibility |
| --- | --- |
| `packages/protocol` | Cross-process message contracts, 4-slot settings, benchmark corpora |
| `packages/core` | Pure domain logic (zero `chrome.*` deps): `LanguageRouter`, `ContextWindowManager`, `TimelineStore`, `DualTrackScheduler`, `LookaheadPretranslator`, `BenchmarkRunner` |
| `packages/providers-asr` | `OmlxRealtimeWsProvider`, `OmlxChunkedHttpProvider`, `ChromeLocalSpeechProvider`, `VadChunker` |
| `packages/providers-mt` | `OmlxOpenAiCompatProvider`, `ChromeBuiltInTranslatorProvider`, model classifier |
| `packages/adapters-site` | YouTube JSON3/XML, Bilibili JSON, WebVTT/SRT, HLS subtitle playlist parsers & sniffer filters |
| `packages/renderer` | Cross-iframe primary `<video>` election, Shadow DOM + `popover="manual"` Top Layer overlay, `requestVideoFrameCallback` sync, Document PiP |
| `apps/extension` | WXT Manifest V3 shell (`background`, `offscreen`, `main-hook`, `content`, `popup`, `sidepanel`, `options`) |
