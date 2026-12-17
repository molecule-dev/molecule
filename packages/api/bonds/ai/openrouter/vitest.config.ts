import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.tests.json',
      include: ['src/__tests__/**/*.test.ts'],
    },
    globals: false,
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    // Live integration tests hit the real OpenRouter API and cost money — they
    // run only through vitest.live.config.ts (`npm run test:live`).
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
  },
})
