import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['source'] },
  test: { include: ['test/**/*.integration.test.ts'], testTimeout: 60_000, hookTimeout: 90_000, fileParallelism: false },
});
