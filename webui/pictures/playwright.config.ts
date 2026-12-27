import { defineConfig, devices } from '@playwright/test'

// Makes the pictures of the README: npx playwright test -c pictures [-g demo]
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 1,
  timeout: 120_000,
  reporter: 'list',
  use: { ...devices['Desktop Chrome'], actionTimeout: 5_000 },
})
