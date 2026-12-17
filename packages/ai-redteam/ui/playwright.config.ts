/** UI-level red-team tests against the local Open WebUI (npm run lab:up). Not part of `npm test`. */
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: '../../../test-results-redteam-ui',
  retries: 0,
  workers: 1,
  timeout: 90_000,
  reporter: [['list']],
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
