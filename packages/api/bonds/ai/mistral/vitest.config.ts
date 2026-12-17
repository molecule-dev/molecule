import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // Live integration tests hit the real Mistral API and cost money — they run
    // only through vitest.live.config.ts (`npm run test:live`).
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/__tests__/**'],
      reporter: ['text', 'json', 'html'],
    },
  },
})
