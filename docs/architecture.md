# Architecture Overview

OmniSub is structured as a decoupled pnpm TypeScript monorepo built for Chromium Manifest V3.

## Pipeline Hierarchy (L1 → L2 → L3)

1. **L1 Platform Native Interception (0 ms latency)**
   - `apps/extension/entrypoints/main-hook.content.ts` runs in `world: "MAIN"` at `document_start`.
   - Non-destructively observes YouTube (`ytInitialPlayerResponse`, `/youtubei/v1/player`, `/api/timedtext`) and Bilibili (`/x/player/wbi/v2`, `aisubtitle.hdslb.com`) without blocking host requests.
   - Replays buffered payloads once the isolated content script connects, eliminating startup races.
2. **L2 Universal Subtitle Sniffing & Full `<track>` Extraction (0 ms latency)**
   - Background Service Worker registers read-only `chrome.webRequest.onCompleted` listeners to detect `.vtt`, `.srt`, HLS subtitle media playlists, and `#EXT-X-MEDIA:TYPE=SUBTITLES` master manifests across websites and iframes.
   - `Html5TrackAdapter.observeFullTracks()` extracts loaded DOM `<track>` cue timelines upfront into `LookaheadPretranslator` (falling back to `cuechange` only if cues load dynamically).
3. **Zero-Wait Pre-Translation, Packed SSE Batching & Two-Tier Cache (`@omni-sub/core`)**
   - **YouTube ASR Coalescing**: `coalesceFragmentedCues()` merges overlapping 1–3 word micro-fragments and deduplicates rolling prefixes before translation (3x–5x fewer LLM calls).
   - **Two-Tier Persistent Cache**: `TwoTierTranslationCache` pairs a 5,000-entry L0 in-memory LRU with an L1 IndexedDB store (`omnisub_cache_v1`, 50,000-entry cap with glossary-hash invalidation), hydrating entire tracks in ONE transaction (`<10ms` replay, 0 LLM calls).
   - **3-Tier Priority Scheduler**: Tier 0 urgent on-screen (`[t - 3s, t + 12s]`), Tier 1 packed SSE lookahead (`[t + 12s, t + 60s]`, 6 cues/request with streaming per-line emission & automatic single-cue missing-line repair), and Tier 2 low-priority background full-VOD prefetch preempted instantaneously on seek via `AbortController`.
   - **KV Cache Alignment & Silent Warmup**: Static instructions sit first in every prompt to maximize `oMLX` RAM+SSD Prefix KV Cache hits; silent 1-token warmup removes cold-start TTFT on active playback.
   - **Fault Tolerance**: `retryWithBackoff` (skipping OOM/4xx/aborts) + `CircuitBreaker` prevent request storms and auto-clear stale errors upon recovery.
4. **L3 Live Audio Fallback (Self-Healing)**
   - For streams or embedded players without native tracks (e.g., Kick live/VOD), `chrome.tabCapture` streams tab audio into an Offscreen Document (`AudioContext.resume()`) running a `100ms` `AudioWorklet` (`16kHz` mono `Int16` PCM).
   - `VadChunker` uses adaptive ambient noise-floor tracking, soft breath-dip splitting, and 160ms hard-cut overlap paired with `deduplicateBoundaryOverlap()`.
   - Supports 2-way pipelined HTTP STT (`POST /v1/audio/transcriptions`) with 503 backoff retries, Realtime WebSocket STT with 5-attempt exponential-backoff auto-reconnect, automatic WS → HTTP failover on handshake failure, and Chrome 139+ local speech fallback.
   - `DualTrackScheduler` combines optional fast drafts (Chrome 138+ Translator API or debounced quality preview) with context-aware quality SSE refinement.

## Chrome MV3 & Local Network Access (LNA) Compliance

- Content Scripts **never** contact `127.0.0.1` / `localhost` directly (avoiding Chrome 142–147+ LNA host-origin blocks).
- All local `oMLX` HTTP/WebSocket traffic runs inside the Background Service Worker and Offscreen Document.

## Workspace Packages

| Package | Responsibility |
| --- | --- |
| `packages/protocol` | Cross-process message contracts, v2 settings schema, cache telemetry types, benchmark corpora |
| `packages/core` | Pure domain logic (zero `chrome.*`/`indexedDB` deps): `TwoTierTranslationCache`, `IncrementalBatchLineParser`, `CircuitBreaker`, `retryWithBackoff`, `LanguageRouter`, `ContextWindowManager`, `TimelineStore`, `DualTrackScheduler`, `LookaheadPretranslator`, `BenchmarkRunner` |
| `packages/providers-asr` | `OmlxRealtimeWsProvider` (auto-reconnect), `OmlxChunkedHttpProvider` (pipelined + retry + overlap dedup), `ChromeLocalSpeechProvider`, adaptive `VadChunker`, `sentence-segmenter` |
| `packages/providers-mt` | `OmlxOpenAiCompatProvider` (SSE + packed batch SSE + silent warmup), `ChromeBuiltInTranslatorProvider`, model classifier |
| `packages/adapters-site` | YouTube JSON3/XML coalescing, Bilibili JSON, WebVTT/SRT, HLS master/media subtitle parsers, full-track `Html5TrackAdapter`, sniffer filters |
| `packages/renderer` | Cross-iframe primary `<video>` election, Shadow DOM + `popover="manual"` Top Layer overlay (video + viewport fallback), `requestVideoFrameCallback` sync, Document PiP |
| `apps/extension` | WXT Manifest V3 shell (`background`, `offscreen`, `main-hook`, `content`, `popup`, `sidepanel`, `options`), IndexedDB cache store, `v1 → v2` migration, real mock-`oMLX` E2E tests |
