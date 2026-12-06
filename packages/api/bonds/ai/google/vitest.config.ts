import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Live integration tests hit the real Google Gemini API and cost money —
    // they run only through vitest.live.config.ts (`npm run test:live`).
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
  },
})
