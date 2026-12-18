import { defineConfig, devices } from '@playwright/test'

// Don't auto-start a web server — tests assume gateway is running separately.
// The chat-grid-drop and workflow-layout specs are driven by their own
// configs via scripts/verify-*.sh (they need a dedicated sandbox home and
// JINN_VERIFY_* env), so they are deliberately not matched here.
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  projects: [
    {
      // Stick-to-bottom and smoke drive the desktop shell (NavRibbon rail).
      name: 'desktop',
      testMatch: /(scroll|smoke)\.spec\.ts$/,
      use: {
        baseURL: 'http://localhost:7779',
        headless: true,
      },
    },
    {
      // The web-resilience and service-worker specs drive the mobile tab bar
      // (the "More" overflow link) and its offline recovery surface, which only
      // render below the lg breakpoint. On the desktop default viewport they
      // fail on the missing link regardless of gateway state.
      name: 'mobile',
      testMatch: '**/web-resilience/*.spec.ts',
      use: {
        baseURL: 'http://localhost:7779',
        headless: true,
        ...devices['Pixel 7'],
      },
    },
  ],
})
