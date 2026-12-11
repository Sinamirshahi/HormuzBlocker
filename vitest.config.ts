import { defineConfig } from 'vitest/config';

// Unit tests only. End-to-end specs (extension/test/e2e) run under Playwright.
export default defineConfig({
  test: {
    include: ['extension/test/unit/**/*.test.ts'],
  },
});
