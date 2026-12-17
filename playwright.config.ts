import 'dotenv/config';
import { defineConfig, devices } from '@playwright/test';

const isCI = !!process.env.CI;
const baseURL = process.env.BASE_URL ?? 'https://practicesoftwaretesting.com';
// A self-hosted Toolshop (Docker on this machine) runs Angular's dev server: 6 parallel workers
// overloaded it (3 random failures, 1.6 min); 2 workers ran 17/17 in 31 s.
const localApp = /localhost|127\.0\.0\.1/.test(baseURL);

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers: isCI || localApp ? 2 : undefined,
  timeout: 45_000,
  expect: { timeout: 10_000 },

  // JSON report is the input for the AI failure-triage bot (Project 2).
  reporter: [
    ['list'],
    ['html', { open: 'never' }],
    ['json', { outputFile: 'test-results/results.json' }],
  ],

  use: {
    baseURL,
    testIdAttribute: 'data-test',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
