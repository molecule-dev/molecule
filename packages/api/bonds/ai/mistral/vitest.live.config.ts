import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/__tests__/*live.integration.test.ts'],
    globals: false,
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
