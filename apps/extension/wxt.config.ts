import { defineConfig } from 'wxt';
import { resolve } from 'node:path';

const packagesRoot = resolve(__dirname, '../../packages');

export default defineConfig({
  outDir: '.output',
  manifest: {
    name: 'OmniSub — 全站双语实时字幕 (oMLX)',
    short_name: 'OmniSub',
    description:
      'Universal bilingual (EN↔ZH) real-time video subtitles for YouTube, Bilibili, Kick & any embedded video powered by local oMLX on Apple Silicon.',
    version: '0.3.0',
    minimum_chrome_version: '116',
    permissions: [
      'tabCapture',
      'offscreen',
      'storage',
      'activeTab',
      'scripting',
      'sidePanel',
      'idle',
      'webRequest'
    ],
    host_permissions: ['http://127.0.0.1/*', 'http://localhost/*', '<all_urls>'],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png'
    },
    action: {
      default_title: 'OmniSub 双语实时字幕',
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png'
      }
    },
    options_ui: {
      open_in_tab: true
    },
    commands: {
      'toggle-live-capture': {
        suggested_key: {
          default: 'Alt+Shift+L',
          mac: 'Alt+Shift+L'
        },
        description: '开启或停止当前标签页实时双语字幕 (tabCapture)'
      },
      'cycle-display-mode': {
        suggested_key: {
          default: 'Alt+Shift+D',
          mac: 'Alt+Shift+D'
        },
        description: '循环切换字幕模式（双语 / 仅译文 / 仅原文 / 隐藏）'
      }
    }
  },
  vite: () => ({
    resolve: {
      alias: {
        '@omni-sub/protocol': resolve(packagesRoot, 'protocol/src/index.ts'),
        '@omni-sub/core': resolve(packagesRoot, 'core/src/index.ts'),
        '@omni-sub/providers-asr': resolve(packagesRoot, 'providers-asr/src/index.ts'),
        '@omni-sub/providers-mt': resolve(packagesRoot, 'providers-mt/src/index.ts'),
        '@omni-sub/adapters-site': resolve(packagesRoot, 'adapters-site/src/index.ts'),
        '@omni-sub/renderer': resolve(packagesRoot, 'renderer/src/index.ts')
      }
    }
  })
});
