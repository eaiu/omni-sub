# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
