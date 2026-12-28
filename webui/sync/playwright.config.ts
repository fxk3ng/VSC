import { defineConfig, devices } from '@playwright/test'

// Two pages on one real engine: npx playwright test -c sync, with VSC_APP as for the pictures.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 2,
  timeout: 60_000,
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], actionTimeout: 5_000 },
})
