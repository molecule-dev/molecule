import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The live suite hits the real xAI API with a real key and only ever runs
    // through `vitest.live.config.ts` (`npm run test:live`) — never here.
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
    typecheck: {
      enabled: true,
      tsconfig: './vitest.typecheck.json',
      include: ['src/__tests__/provider.test.ts'],
    },
    globals: true,
    environment: 'node',
  },
})
