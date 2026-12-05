import { defineConfig } from '@playwright/test';

/**
 * E2E contra a stack local (API :3000 + workers + web :5173 + seed).
 * Usa o Microsoft Edge instalado (channel "msedge"); troque por PW_CHANNEL=chrome se preferir.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: process.env.WEB_URL ?? 'http://localhost:5173', channel: process.env.PW_CHANNEL ?? 'msedge', trace: 'retain-on-failure' },
});
