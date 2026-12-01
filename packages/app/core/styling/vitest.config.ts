import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.tests.json',
      include: [...configDefaults.typecheck.include, 'src/__tests__/utilities.test.ts'],
    },
  },
})
