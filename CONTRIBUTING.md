# Contributing to OmniSub

Thank you for your interest in contributing to **OmniSub**!

## Prerequisites

- Node.js `>= 22`
- pnpm `12.x`
- Chromium-based browser (Chrome / Edge / Brave `>= 116`)
- Optional for local inference: [oMLX](https://github.com/jundot/omlx) running on `http://127.0.0.1:8000`

## Development Workflow

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Load `apps/extension/.output/chrome-mv3` via `chrome://extensions` (Developer mode → Load unpacked).

## Architecture Guidelines

1. **Zero `chrome.*` APIs in `packages/core`**: Keep domain logic (routing, scheduling, pre-translation, timeline, benchmark) pure and unit-testable in Vitest.
2. **LNA Compliance (Chrome 142–147+)**: Never send requests to `127.0.0.1` / `localhost` from Content Scripts; route all local model HTTP/WebSocket traffic through the Background Service Worker or Offscreen Document.
3. **Safe DOM Rendering**: Never assign untrusted subtitle or model output to `innerHTML`; always use `textContent`.
4. **MV3 Service Worker Lifecycle**: Register all `chrome.*` event listeners synchronously at the top level of `background.ts`.

## Pull Requests

- Run `pnpm typecheck && pnpm test && pnpm build` before opening a PR.
- Add or update Vitest unit tests when changing parsers, schedulers, or providers.
- Keep PRs focused and well-scoped.
