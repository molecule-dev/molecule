/**
 * Bundles the dedicated blob worker into a self-contained ESM file in `dist/`
 * so Vite, Webpack, and other bundlers can emit it cleanly via
 * `new Worker(new URL('./blob.worker.js', import.meta.url), { type: 'module' })`
 * with zero app-side configuration.
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

await build({
  entryPoints: [join(root, 'src', 'blob.worker.ts')],
  outfile: join(root, 'dist', 'blob.worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: false,
  minify: true,
})
