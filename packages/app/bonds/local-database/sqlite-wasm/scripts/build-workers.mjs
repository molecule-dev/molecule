/**
 * Bundles both dedicated database workers (`sqlite-wasm.worker.js` and
 * `wa-sqlite.worker.js`) into self-contained ESM files in `dist/` and copies
 * their companion WebAssembly assets right beside them so Vite, Webpack, and
 * other bundlers emit everything via standard `new URL('./...', import.meta.url)`
 * with zero app-side configuration.
 */
import { copyFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const dist = join(root, 'dist')
const require = createRequire(import.meta.url)

await Promise.all([
  build({
    entryPoints: [join(root, 'src', 'sqlite-wasm.worker.ts')],
    outfile: join(dist, 'sqlite-wasm.worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: false,
    minify: true,
  }),
  build({
    entryPoints: [join(root, 'src', 'wa-sqlite.worker.ts')],
    outfile: join(dist, 'wa-sqlite.worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    sourcemap: false,
    minify: true,
  }),
])

const sqliteWasmPath = require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm')
copyFileSync(sqliteWasmPath, join(dist, 'sqlite3.wasm'))

const sqliteOpfsProxyPath = join(dirname(sqliteWasmPath), 'sqlite3-opfs-async-proxy.js')
if (existsSync(sqliteOpfsProxyPath)) {
  copyFileSync(sqliteOpfsProxyPath, join(dist, 'sqlite3-opfs-async-proxy.js'))
}

const waSqlitePkgDir = dirname(require.resolve('@journeyapps/wa-sqlite/package.json'))
copyFileSync(
  join(waSqlitePkgDir, 'dist', 'wa-sqlite-async.wasm'),
  join(dist, 'wa-sqlite-async.wasm'),
)
