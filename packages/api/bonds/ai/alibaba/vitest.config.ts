import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The live suite hits the real DashScope API with a real key and only ever
    // runs through `vitest.live.config.ts` (`npm run test:live`) — never here.
    // `*live…` (not `*.live…`): the globber needs a literal dot before "live",
    // which the `live.integration.test.ts` filename does not have.
    exclude: [...configDefaults.exclude, '**/*live.integration.test.ts'],
    globals: true,
    environment: 'node',
  },
})
