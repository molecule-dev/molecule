import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // `*live…` (not `*.live…`): the globber needs a literal dot before "live",
    // which the `live.integration.test.ts` filename does not have.
    include: ['src/__tests__/*live.integration.test.ts'],
    globals: true,
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
