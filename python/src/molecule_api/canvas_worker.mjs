import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [packages, expectedVersion] = process.argv.slice(2)

try {
  const folder = join(packages, 'node_modules', '@molecule', 'api-canvas-render')
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  if (manifest.version !== expectedVersion) throw new Error('Unexpected canvas runtime version')
  const { renderPng } = await import(pathToFileURL(join(folder, 'dist', 'index.js')).href)
  const { doc, options } = JSON.parse(readFileSync(0, 'utf8'), (_key, value) =>
    typeof value?.$moleculeCanvasBuffer === 'string'
      ? Buffer.from(value.$moleculeCanvasBuffer, 'base64')
      : value,
  )
  process.stdout.write(await renderPng(doc, options))
} catch (_error) {
  process.exitCode = 1
}
