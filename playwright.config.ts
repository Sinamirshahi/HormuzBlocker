import { defineConfig } from '@playwright/test';

// The extension is built by `npm run build:test` before Playwright starts
// (see the test:e2e script). Each test gets a fresh browser profile.
export default defineConfig({
  testDir: 'extension/test/e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: process.env.CI ? 1 : 2,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
});
