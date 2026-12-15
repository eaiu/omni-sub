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
    - **Fault Tolerance & Buffer Lock**: `retryWithBackoff` (skipping OOM/4xx/aborts) + `CircuitBreaker` prevent request storms; `LookaheadPretranslator.getBufferStatus()` drives the optional startup/seek **Subbed-Sync Buffer Lock** (clickable Top Layer skip pill + `4.5s` safety timeout) so uncached videos auto-resume only once the upcoming 8s of bilingual subtitles are ready.
4. **L3-VOD Audio Look-Ahead Pre-Subbing (Zero Video Delay)**
   - **HLS VOD Path** (e.g. Kick VOD): Sniffs media `.m3u8` via `webRequest`, selects dedicated `TYPE=AUDIO` or lowest-bandwidth variant (`parseHlsMasterMediaStream` / `parseHlsMediaPlaylistSegments`), prefetches future segments `[t - 2s, t + 45s]` via `VodAudioLookaheadScheduler`, strips video packets with an ISO/IEC 13818-1 MPEG-TS ADTS AAC demuxer (`extractAdtsFromMpegTs`) or prepends `#EXT-X-MAP` init headers, decodes in ~5ms inside Offscreen `AudioContext.decodeAudioData()`, runs `oMLX` `verbose_json` WAV ASR (`transcribeWavSegmentOmlx`), and appends timestamped seeds directly into `LookaheadPretranslator`.
   - **Universal MSE DASH Tap**: Passive `MAIN`-world `mse-audio-hook.content.ts` taps `MediaSource.addSourceBuffer` / `SourceBuffer.appendBuffer` for `audio/*` buffers when activated on captionless players, feeding future buffered audio segments into the same Offscreen decode → ASR → pre-translation pipeline without delaying video frames or restricting playback speed.
5. **L3-Live Audio Fallback & Optional Synchronized Time-Shift Engine**
   - For real-time livestreams without future audio, `chrome.tabCapture` streams tab audio into an Offscreen Document running a `100ms` `AudioWorklet` (`16kHz` mono `Int16` PCM) with adaptive `VadChunker`, 2-way pipelined HTTP STT + Realtime WS auto-reconnect + automatic WS → HTTP failover.
   - **Optional Live Time-Shift (`5–12s`, default `7s`)**: Offscreen Web Audio `DelayNode` delays speaker playback while ASR runs on the un-delayed signal; hardware WebCodecs H.264 `VideoTimeShiftEngine` (`VideoEncoder → FIFO → VideoDecoder`) delays `<video>` frames onto a pointer-transparent `<canvas>` anchored to the shared `captureStartedAtMs` epoch clock (`computeDelayedPlaybackClockMs`) so delayed video, audio, and pre-finalized subtitles render in millisecond sync. DRM/non-CORS `VideoFrame` probe failure immediately resets Offscreen `DelayNode` to `0s`.

## 3-Layer Configuration Persistence

1. **Deterministic Manifest Public Key**: `wxt.config.ts` embeds an RSA-2048 `"key"` pinning the unpacked Extension ID to `bkhkfieidolkogmgmfbpnoiahablbelh` across folder renames and version upgrades, preserving `chrome.storage` and IndexedDB caches.
2. **Dual Storage + Lossless Migration**: `storage.ts` writes `chrome.storage.local` and mirrors to `chrome.storage.sync` for automatic recovery, migrating `v1 → v2 → v3` without discarding user models or glossary terms.
3. **Portable JSON & Local File Sync**: Options provides one-click JSON export/import (`omnisub-config.json`) plus File System Access API binding (`config-file-sync.ts`) that persists a `FileSystemFileHandle` in IndexedDB and auto-mirrors every save to disk.

## Chrome MV3 & Local Network Access (LNA) Compliance

- Content Scripts **never** contact `127.0.0.1` / `localhost` directly (avoiding Chrome 142–147+ LNA host-origin blocks).
- All local `oMLX` HTTP/WebSocket traffic runs inside the Background Service Worker and Offscreen Document.

## Workspace Packages

| Package | Responsibility |
| --- | --- |
| `packages/protocol` | Cross-process message contracts, v3 settings schema (`SubbedSyncConfig`), cache/VOD/time-shift telemetry types, benchmark corpora |
| `packages/core` | Pure domain logic (zero `chrome.*`/`indexedDB` deps): `TwoTierTranslationCache`, `IncrementalBatchLineParser`, `CircuitBreaker`, `retryWithBackoff`, `LanguageRouter`, `ContextWindowManager`, `TimelineStore`, `DualTrackScheduler`, `LookaheadPretranslator` (with `getBufferStatus` & `appendSeeds`), `VodAudioLookaheadScheduler`, `BenchmarkRunner` |
| `packages/providers-asr` | `OmlxRealtimeWsProvider` (auto-reconnect), `OmlxChunkedHttpProvider` + `transcribeWavSegmentOmlx` (`verbose_json`), `ChromeLocalSpeechProvider`, adaptive `VadChunker`, `sentence-segmenter`, ISO MPEG-TS/fMP4/WebM `media-demux` |
| `packages/providers-mt` | `OmlxOpenAiCompatProvider` (SSE + packed batch SSE + silent warmup), `ChromeBuiltInTranslatorProvider`, model classifier |
| `packages/adapters-site` | YouTube JSON3/XML coalescing, Bilibili JSON, WebVTT/SRT, HLS subtitle & media master/segment parsers, full-track `Html5TrackAdapter`, sniffer filters |
| `packages/renderer` | Cross-iframe primary `<video>` election, Shadow DOM + `popover="manual"` Top Layer overlay (video + viewport + status pill), `requestVideoFrameCallback` sync, hardware WebCodecs `VideoTimeShiftEngine`, Document PiP |
| `apps/extension` | WXT Manifest V3 shell (`background`, `offscreen`, `main-hook`, `mse-audio-hook`, `content`, `popup`, `sidepanel`, `options`), IndexedDB cache store, `v1 → v2 → v3` dual storage & local file sync, mock-`oMLX` E2E tests |
