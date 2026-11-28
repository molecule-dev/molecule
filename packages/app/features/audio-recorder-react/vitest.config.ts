import { fileURLToPath } from 'node:url'

import { configDefaults, defineConfig } from 'vitest/config'

const testOptions = {
  globals: true,
  environment: 'jsdom',
  testTimeout: 10000,
  hookTimeout: 10000,
  fileParallelism: false,
  pool: 'forks',
}

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          ...testOptions,
          name: 'browser',
          include: configDefaults.include,
          exclude: [...configDefaults.exclude, 'src/__tests__/native.test.tsx'],
          setupFiles: ['src/__tests__/browser-fixture.ts'],
        },
      },
      {
        // Select the kit's actual native entry without applying native export
        // conditions to the test runner. React Native Web renders its hosts.
        resolve: {
          alias: [
            {
              find: /^@molecule\/app-ui-react\/elements$/,
              replacement: fileURLToPath(
                new URL('../../frameworks/react-ui/src/elements/native.ts', import.meta.url),
              ),
            },
            {
              find: /^@molecule\/app-ui-react-native\/elements$/,
              replacement: fileURLToPath(
                new URL('../../frameworks/react-native-ui/src/elements/index.ts', import.meta.url),
              ),
            },
          ],
        },
        test: {
          ...testOptions,
          name: 'native',
          include: ['src/__tests__/native.test.tsx'],
        },
      },
    ],
  },
})
