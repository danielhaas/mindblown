import { defineConfig } from '@playwright/test';

/**
 * Browser checks against the e2e harness page (e2e/harness.tsx) on the
 * Vite dev server — no API server: each spec answers /api itself.
 * `pnpm turbo e2e --filter=@mindblown/mindmap` (builds the packages the specs import first)
 */
const PORT = Number(process.env.E2E_PORT ?? 5199);

export default defineConfig({
  testDir: './e2e',
  testMatch: '*.e2e.ts',
  fullyParallel: true, // spreads one long file (map-header) over workers and shards
  // Vite serves the app unbundled, so a page load takes seconds on a small CI runner. No `retries`:
  // they would hide a real bug that shows now and then (#948).
  timeout: 90_000,
  expect: { timeout: 20_000 },
  // A failure leaves a screenshot in test-results, beside Playwright's own page snapshot.
  use: { baseURL: `http://localhost:${PORT}`, screenshot: 'only-on-failure' },
  webServer: {
    command: `vite --port ${PORT} --strictPort --open false`,
    url: `http://localhost:${PORT}/e2e/harness.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
