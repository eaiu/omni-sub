# OmniSub

[![CI](https://github.com/eaiu/omni-sub/actions/workflows/ci.yml/badge.svg)](https://github.com/eaiu/omni-sub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4.svg)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)

面向 Chromium 浏览器的全站中英双语实时字幕插件，直连本机 [oMLX](https://github.com/jundot/omlx)（OpenAI 兼容接口），无需额外中转服务。

## 核心能力

- **L1/L2 熟肉起播缓冲锁与零等待缓存**：自动捕获 YouTube / B站原生字幕、HTML5 `<track>` 及全站 `.vtt`/`.srt`/HLS 字幕；起播/拖拽短暂缓冲前方 8s 译文即自动续播（点击胶囊可跳过），配合 **打包流式批翻（4x–8x 吞吐）+ IndexedDB 持久缓存（重刷 0ms 秒开）**。
- **L3 点播音轨超前预制熟肉 & 直播音画时移**：无字幕点播/Kick 回放通过 HLS/MSE 提前解轨识别未来 45s 音轨（**不延迟画面、支持倍速**）；真直播支持可选 **6–8s 硬件 WebCodecs + Web Audio 音画字同步时移**（DRM/跨域自动退回 0 延迟防错位）。
- **三层配置持久化（更新不丢配置）**：固定扩展 ID（覆盖/换目录解压自动保留配置与缓存）+ Chrome Sync 自动镜像 + 一键 JSON 导入/导出及本机 `omnisub.config.json` 自动落盘同步。
- **本地模型热切换与现代渲染**：自动发现并预热本机 `oMLX` 模型，内置 Benchmark 测速台；Shadow DOM + Top Layer 防遮挡、侧边栏可检索字幕本（导出 SRT / Markdown）与 Document PiP 悬浮窗。

## 快速开始

1. **获取扩展**：前往 [Releases](https://github.com/eaiu/omni-sub/releases) 下载最新 `omni-sub-*-chrome-mv3.zip` 并解压（或按下方命令本地构建）。
2. **加载到浏览器**：打开 `chrome://extensions` → 开启 **开发者模式** → **加载已解压的扩展程序** → 选择解压目录（扩展 ID 固定为 `bkhkfieidolkogmgmfbpnoiahablbelh`，后续版本解压更新自动保留配置）。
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
