import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@omni-sub/protocol': resolve(__dirname, 'packages/protocol/src/index.ts'),
      '@omni-sub/core': resolve(__dirname, 'packages/core/src/index.ts'),
      '@omni-sub/providers-asr': resolve(__dirname, 'packages/providers-asr/src/index.ts'),
      '@omni-sub/providers-mt': resolve(__dirname, 'packages/providers-mt/src/index.ts'),
      '@omni-sub/adapters-site': resolve(__dirname, 'packages/adapters-site/src/index.ts'),
      '@omni-sub/renderer': resolve(__dirname, 'packages/renderer/src/index.ts')
    }
  },
  test: {
    include: ['packages/**/tests/**/*.test.ts', 'apps/**/tests/**/*.test.ts'],
    environment: 'node',
    globals: false
  }
});
