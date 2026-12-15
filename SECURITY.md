# Security Policy

## Privacy & Local-First Design

- OmniSub does not collect telemetry or upload browsing history.
- Audio streams and subtitle text are only sent to the local/custom OpenAI-compatible endpoint configured by the user (default: `http://127.0.0.1:8000`) or processed on-device via built-in Chrome AI/Speech APIs.
- Read-only `webRequest` sniffing is strictly limited to detecting subtitle payloads (`.vtt`, `.srt`, subtitle `.m3u8`) and ignores `localhost` / `127.0.0.1`.

## Reporting a Vulnerability

If you discover a security vulnerability, please avoid opening a public issue with exploit details. Instead, report it privately via [GitHub Security Advisories](https://github.com/eaiu/omni-sub/security/advisories/new) or contact the maintainer.
