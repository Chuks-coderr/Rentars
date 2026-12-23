import { defineConfig, devices } from '@playwright/test';

// Cross-browser coverage (firefox/webkit) is expensive and flaky-prone, so
// plain `yarn e2e` selects only the Chromium projects (desktop + Android
// viewport). The full matrix (firefox, webkit, iOS Safari) runs on push-to-main
// CI jobs and via `yarn e2e:matrix`.
//
// Project names are load-bearing: CI workflows and package.json e2e scripts
// filter with `--project=<name>` (chromium, firefox, webkit, mobile-chrome,
// mobile-safari). Keep those names in sync with:
//   .github/workflows/ci.yml        (frontend-e2e, accessibility-audit)
//   .github/workflows/smoke-tests.yml
//   apps/web/package.json           (e2e* scripts)

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI
    ? [['html', { open: 'never' }], ['github']]
    : [['html', { open: 'on-failure' }]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3001',
    // Capture diagnostics on failure so regressions can be diagnosed from CI
    // artifacts alone.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  // Visual regression snapshots are stored adjacent to each spec file so that
  // baselines are versioned in Git alongside the tests that reference them.
  snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}{ext}',
  // Tolerances for snapshot comparisons — overridden per-test where needed.
  // Material layout regressions (clipped controls, shifted breakpoints) must
  // fail the run, so the pixel-diff budget is intentionally tight.
  expect: {
    toHaveScreenshot: {
      // Ignore anti-aliasing differences between platforms
      threshold: 0.2,
      // Fail on any material layout change rather than only large ones
      maxDiffPixelRatio: 0.01,
      // Stabilise animations before capturing
      animations: 'disabled',
      caret: 'hide',
    },
  },
  // Keyboard and touch interaction checks (focus trapping, escape/cancel
  // semantics, validation focus, step navigation) run against the same
  // responsive projects as the visual regression suite. The timeout is
  // generous enough for multi-step flows on emulated touch devices.
  timeout: 60_000,
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      // Ignore anti-aliasing differences between platforms
      threshold: 0.2,
      // Fail on any material layout change rather than only large ones
      maxDiffPixelRatio: 0.01,
      // Stabilise animations before capturing
      animations: 'disabled',
      caret: 'hide',
    },
  },
  projects: [
    // Required CI coverage: Chromium desktop + mobile viewports.
    // `chromium` and `mobile-chrome` share the Chromium browser download.
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'] },
    },
    // iOS Safari viewport — requires the WebKit browser download.
    {
      name: 'mobile-safari',
      use: { ...devices['iPhone 13'] },
    },
    // Full-matrix engines — run on push-to-main CI and via `yarn e2e:matrix`.
    // Not part of the default `yarn e2e` selection.
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
    // Documented responsive breakpoints used by the visual regression suite.
    // Each project pins a viewport so snapshots are captured at the exact
    // widths documented for property detail, search, booking and host
    // listing pages. The same projects also run the keyboard/touch
    // interaction specs (e2e/responsive and e2e/keyboard).
    {
      name: 'responsive-narrow',
      testMatch: /(responsive|keyboard).*\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 375, height: 812 },
        isMobile: true,
        hasTouch: true,
      },
    },
    {
      name: 'responsive-medium',
      testMatch: /(responsive|keyboard).*\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 768, height: 1024 },
        hasTouch: true,
      },
    },
    {
      name: 'responsive-wide',
      testMatch: /(responsive|keyboard).*\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
    ...(fullMatrix
      ? [
          {
            name: 'firefox-desktop',
            use: { ...devices['Desktop Firefox'] },
          },
          {
            name: 'webkit-desktop',
            use: { ...devices['Desktop Safari'] },
          },
        ]
      : []),
  ],
  webServer: {
    command: process.env.CI ? 'yarn start' : 'yarn dev',
    url: 'http://localhost:3001',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      PORT: '3001',
    },
  },
});
