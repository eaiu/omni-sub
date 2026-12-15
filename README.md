# OmniSub

[![CI](https://github.com/eaiu/omni-sub/actions/workflows/ci.yml/badge.svg)](https://github.com/eaiu/omni-sub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)

面向 Chromium 浏览器的全站中英双语实时字幕插件，直连本机 [oMLX](https://github.com/jundot/omlx)（OpenAI 兼容接口），无需额外中转服务。

## 核心能力

- **L1/L2 原生直采与全站嗅探（0 延迟）**：自动静默捕获 YouTube / B站字幕、HTML5 `<track>` 及全站 `.vtt` / `.srt` / HLS 字幕；智能合并微碎片字幕，采用 **打包流式批翻（4x–8x 吞吐）+ 三级前瞻/后台全片预翻 + IndexedDB 持久缓存（重刷 0ms 秒开）**。
- **L3 实时音频兜底（自愈架构）**：适配 Kick 直播/回放与无字幕视频，100ms 低延迟 AudioWorklet + 自适应降噪 VAD + 重叠词去重，支持 503 退避重试、WS 断线自动重连与 WS → HTTP 无缝降级。
- **本地模型预热、热切换与测速**：自动发现本机 `oMLX` 模型并静默预热消除冷启动延迟，内置 Benchmark 测速台对比 TTFT、P95 与译文质量，一键切换主力模型。
- **现代渲染体验**：Shadow DOM + Top Layer 防遮挡、全屏与无视频视口自适应、可检索侧边栏字幕本（导出 SRT / Markdown）与 Document PiP 悬浮字幕窗。

## 快速开始

1. **获取扩展**：前往 [Releases](https://github.com/eaiu/omni-sub/releases) 下载最新 `omni-sub-*-chrome-mv3.zip` 并解压（或按下方命令本地构建）。
2. **加载到浏览器**：打开 `chrome://extensions` → 开启 **开发者模式** → **加载已解压的扩展程序** → 选择解压目录（或 `apps/extension/.output/chrome-mv3`）。
3. **连接本机 oMLX**：启动本机 `oMLX`（默认 `http://127.0.0.1:8000`），打开扩展 **选项页** 测试连接、测速并选择主力模型。

## 快捷键

- `Option / Alt + Shift + L`：开启或停止当前标签页 L3 实时音频双语字幕
- `Option / Alt + Shift + D`：循环切换显示模式（双语 / 仅译文 / 仅原文 / 隐藏）

## 本地开发

> 需要 Node.js `>= 22` 与 `pnpm 12`。

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## 文档

- [架构设计](docs/architecture.md) · [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全与隐私](SECURITY.md) · [MIT License](LICENSE)
