import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Live vendor tests run only through vitest.live.config.ts (npm run test:live).
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
  },
})
