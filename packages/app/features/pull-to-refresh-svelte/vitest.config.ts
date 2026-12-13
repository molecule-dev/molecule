import { svelte } from '@sveltejs/vite-plugin-svelte'
import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [svelte({ compilerOptions: { dev: false }, emitCss: false })],
  resolve: {
    conditions: ['browser'],
  },
  test: {
    exclude: [...configDefaults.exclude, 'dist/**', '.svelte-kit/**'],
    globals: true,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    pool: 'forks',
    server: { deps: { inline: ['svelte'] } },
  },
})
