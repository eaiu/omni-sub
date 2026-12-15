# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-15

### Added
- **Raw-to-Subbed Startup Buffer Lock (`LookaheadPretranslator` + Top Layer Status Pill)**: Briefly holds playback on uncached L1/L2/L3-VOD start or seek until the upcoming `8s` of bilingual subtitles are translated, then auto-resumes with zero raw-caption flicker (clickable Top Layer pill to skip anytime, `4.5s` safety timeout, and 0ms bypass on cached videos).
- **L3-VOD Audio Look-Ahead Pre-Subbing (Zero Video Delay)**:
  - **HLS VOD Path** (e.g., Kick replays): Sniffs `.m3u8` media playlists, resolves audio-only or lowest-bandwidth variants (`parseHlsMasterMediaStream` / `parseHlsMediaPlaylistSegments`), prefetches future segments `[t-2s, t+45s]` via `VodAudioLookaheadScheduler`, demuxes MPEG-TS ADTS AAC (`extractAdtsFromMpegTs`) or prepends `#EXT-X-MAP` init headers, decodes in ~5ms via Offscreen `AudioContext.decodeAudioData()`, transcribes with `oMLX` `verbose_json` timestamps (`transcribeWavSegmentOmlx`), and feeds directly into packed SSE translation + IndexedDB cache without delaying video or breaking 2x playback speed.
  - **Universal MSE DASH Tap**: Passive `MAIN`-world `mse-audio-hook.content.ts` captures buffered future `audio/*` segments on captionless YouTube/Bilibili/course players into the same Offscreen decode → ASR → pre-translation pipeline.
- **L3-Live Optional Synchronized Time-Shift Engine (6–8s Raw-to-Subbed Live)**: Combines Offscreen Web Audio `DelayNode` (`5–12s`, default `7s`) with hardware-accelerated WebCodecs H.264 `VideoTimeShiftEngine` (`VideoEncoder → FIFO → VideoDecoder` on a pointer-transparent `<canvas>`) anchored to a shared `captureStartedAtMs` epoch clock so delayed video, audio, and pre-finalized bilingual subtitles arrive in millisecond sync. Automatically probes `new VideoFrame(video)` and resets audio delay to `0s` on DRM/non-CORS streams so audio and video never diverge.
- **3-Layer Configuration Persistence (Zero Settings Loss on Update)**:
  - **Layer 1**: Deterministic RSA-2048 `"key"` in `manifest.json` permanently pins the unpacked Extension ID (`bkhkfieidolkogmgmfbpnoiahablbelh`) across folder renames and version upgrades, preserving `chrome.storage` and IndexedDB caches.
  - **Layer 2**: Automatic dual storage (`chrome.storage.local` + `chrome.storage.sync` mirror & auto-recovery) with lossless `v1 → v2 → v3` migration.
  - **Layer 3**: One-click `omnisub-config.json` JSON export/import plus optional File System Access API local config file binding (`omnisub.config.json`) that mirrors every save directly to disk.
- **UI Controls & E2E Tests**: Added Popup VOD Look-Ahead button, live time-shift toggle, buffered-ahead indicators, SidePanel `L3点播`/time-shift badges, Options Config Persistence & Subbed-Sync cards, MPEG-TS/HLS/time-shift unit tests, and 2 new mock-`oMLX` E2E tests (L3-VOD HLS Look-Ahead + Buffer Lock and L3-Live 3-Track Clock Sync).

## [0.3.0] - 2026-12-15

### Added
- **Two-Tier Persistent Translation Cache (0 ms Replay)**: Added L0 in-memory LRU (5,000 entries) + L1 IndexedDB persistent store (`omnisub_cache_v1`, up to 50,000 entries with automatic LRU pruning and glossary-hash invalidation). Reopening or reloading a video restores the entire bilingual track in a single IndexedDB transaction with zero LLM calls.
- **Packed Multi-Cue SSE Streaming Batch Translation (4x–8x Throughput)**: Added KV-cache-aligned numbered `[1]..[N]` batch prompts (`batch-protocol.ts`) with incremental line-by-line SSE emission and automatic transparent single-cue repair whenever the model skips an index.
- **3-Tier Zero-Wait `LookaheadPretranslator`**: Tier 0 urgent on-screen streaming (`[t-3s, t+12s]`), Tier 1 packed lookahead (`[t+12s, t+60s]`), and Tier 2 low-priority background full-VOD prefetch preempted instantaneously on user seek via `AbortController`.
- **Silent Model Warmup**: Sends a 1-token warmup call on active playback or live capture startup (throttled every 5 min) to eliminate cold-start TTFT on local `oMLX` weights.
- **YouTube ASR Coalescing & Full HTML5 `<track>` Prefetch**: Coalesces noisy overlapping YouTube `fmt=json3` / XML micro-fragments and rolling prefixes into clean sentence cues (3x–5x fewer LLM calls) and extracts full HTML5 `<track>` cues upfront into `LookaheadPretranslator`, plus HLS master manifest `#EXT-X-MEDIA:TYPE=SUBTITLES` discovery.
- **Adaptive VAD, Self-Healing ASR & Resilience**: Halved AudioWorklet frame latency (`200ms → 100ms`), added adaptive noise-floor tracking, soft breath-dip splitting, 160ms hard-cut acoustic overlap + boundary word deduplication, bounded backoff retry (skipping OOM/4xx/aborts), `CircuitBreaker`, 5-attempt WS auto-reconnect, automatic Offscreen WS → HTTP failover, `AudioContext.resume()`, and lossless `v1 → v2` settings migration.
- **Viewport Overlay & Acceleration Controls**: Added viewport-centered fallback overlay (`mountViewport()`) for audio-only/canvas pages, cache hit-rate telemetry in Popup, and cache/batch/prefetch/warmup controls in Options.
- **Real Mock-`oMLX` E2E & Stress Test Suite**: Verified full HTTP + SSE + RFC6455 WebSocket pipelines, fault injection (HTTP 503 retry, dropped batch line repair, zero-retry OOM), WS reconnect, and 120-cue stress loads (41 automated tests).

## [0.2.1] - 2026-12-15

### Fixed
- **Live Sentence Segmentation**: Added incremental sentence & clause splitting (`sentence-segmenter.ts`) + silence/stall auto-commit to `OmlxRealtimeWsProvider`, and 2-way pipelined concurrency + sentence splitting to `OmlxChunkedHttpProvider`, eliminating unbounded single-card `INTERIM` walls on fast non-stop livestreams (e.g., Kick).
- **Fast Bilingual Output**: Switched default L3 ASR mode to `omlx-chunked-http` (`3.6s` hard chunk / `320ms` silence) and added debounced quality-track preview fallback in `DualTrackScheduler` when Chrome built-in `Translator` is unavailable in the MV3 Service Worker.
- **In-Page Overlay & PiP**: Auto-inject `content.js` on already-open tabs when starting live capture, stop VOD `FrameSyncController` from conflicting with live session timestamps, re-promote Top Layer popover if dismissed, and fix `DocumentPipOverlay` vertical layout & status reset.
- **Model Discovery**: Properly classify `conformer` / `transcribe` / `firered-asr` models as ASR instead of MT Benchmark candidates.

## [0.2.0] - 2026-12-15

### Added
- **L1 Platform Native Hooks (`MAIN` world)**: Non-destructive interception for YouTube (`ytInitialPlayerResponse`, `/youtubei/v1/player`, `/api/timedtext`) and Bilibili (`/x/player/wbi/v2`, `aisubtitle.hdslb.com`) with replay buffering and SPA navigation resets.
- **L2 Read-Only Network Sniffer**: Automatic detection of `.vtt`, `.srt`, and HLS subtitle `.m3u8` playlists across websites and iframes via MV3 `chrome.webRequest.onCompleted`.
- **Look-ahead Pre-Translation Engine**: Sliding window `[t - 3s, t + lookaheadSec]` pre-translator with bounded concurrency, rolling context, LRU cache reuse, and instant `AbortController` preemption on video seek.
- **UI Enhancements**: Pipeline mode pill (`L1` / `L2` / `L3`), native track switcher and live pre-translation progress bar in Popup; live transcript keyword search and active-tab sync in SidePanel; sniffer & lookahead settings in Options.

## [0.1.0] - 2026-12-14

### Added
- Decoupled TypeScript Monorepo (`protocol`, `core`, `providers-asr`, `providers-mt`, `adapters-site`, `renderer`, `extension`).
- **L3 Universal Live Audio Pipeline**: `chrome.tabCapture` + Offscreen `AudioWorklet` (16kHz mono PCM16) streaming directly to local `oMLX` Realtime WebSocket / VAD Chunked HTTP ASR, plus Chrome 139+ local speech fallback.
- **Dual-Track Translation & Bilingual Routing**: EN ↔ ZH and mixed code-switching router with optional Chrome 138+ Translator fast draft + `oMLX` OpenAI-compatible SSE refinement.
- **Model Control Center & Built-in Benchmark Lab**: Auto-discover models via `GET /v1/models`, hot-swap 4 slots, and benchmark TTFT / P95 / tok/s across 4 curated bilingual suites.
- **Modern Rendering**: Shadow DOM + `popover="manual"` Top Layer overlay, fullscreen migration, `requestVideoFrameCallback()` sync, SidePanel SRT/Markdown export, and Document Picture-in-Picture floating caption window.
