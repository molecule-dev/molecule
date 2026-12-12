import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { showcaseComponents } from '../../packages/app/core/ui-showcase/src/components.ts'

// Keep the catalog in the UI target so the native icon bond needs no resource access
// across SwiftPM module boundaries. Only the marked region is generated.
const app = resolve(import.meta.dirname, '../../packages/app')
const folder = resolve(app, 'bonds/icons/molecule/src/icons')
const destination = resolve(import.meta.dirname, '../Sources/MoleculeUI/IconLibrary.swift')
const contract = readFileSync(resolve(app, 'core/icons/src/types.ts'), 'utf8')
const union = contract.split('export type ComponentIconName =')[1]
if (!union) throw new Error('Missing required icon contract')
const required = [...union.matchAll(/^\s*\|\s*'([^']+)'/gm)].map((m) => m[1])
const glyphs = new Map()
const exports = readFileSync(resolve(folder, 'index.ts'), 'utf8')
for (const line of exports.trim().split('\n')) {
  const match = line.match(/^export \* from '\.\/([a-z0-9-]+)\.js'$/)
  if (!match) throw new Error('Unknown icon export: ' + line)
  const module = await import(pathToFileURL(resolve(folder, match[1] + '.ts')))
  for (const [field, data] of Object.entries(module)) {
    if (!Array.isArray(data?.paths)) continue
    const name = field.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
    if (glyphs.has(name)) throw new Error('Duplicate icon ' + name)
    glyphs.set(name, { field, data })
  }
}
if (!required.length || new Set(required).size !== required.length)
  throw new Error('Invalid core icon contract')
for (const key of required) if (!glyphs.has(key)) throw new Error('Missing core icon ' + key)
const names = [...required, ...[...glyphs.keys()].filter((name) => !required.includes(name)).sort()]
const cases = names.map((name) => {
  const field = glyphs.get(name).field
  return '  case ' + field + (field === name ? '' : ' = ' + JSON.stringify(name))
})
const icons = names.map(
  (name) => '      ' + JSON.stringify(name) + ':' + JSON.stringify(glyphs.get(name).data),
)
const specs = showcaseComponents.map(
  ({ propMatrix, ...rest }) =>
    '      ' +
    JSON.stringify({
      ...rest,
      propMatrix: Object.entries(propMatrix).map(([name, values]) => ({ name, values })),
    }),
)
const begin = '// BEGIN GENERATED ICON AND SHOWCASE CATALOG'
const end = '// END GENERATED ICON AND SHOWCASE CATALOG'
const source = readFileSync(destination, 'utf8')
const start = source.indexOf(begin)
const finish = source.indexOf(end)
if (start < 0 || finish < start) throw new Error('Missing Swift catalog markers')
const data = [
  begin,
  '// Regenerate with node scripts/sync-icons.mjs.',
  'public enum IconName: String, CaseIterable, Sendable {',
  ...cases,
  '',
  '  public static let required = Set(allCases.prefix(' + required.length + '))',
  '}',
  '',
  'private enum IconCatalog {',
  '  static let artwork = #"""',
  '    {',
  icons.join(',\n'),
  '    }',
  '    """#',
  '  static let showcase = #"""',
  '    [',
  specs.join(',\n'),
  '    ]',
  '    """#',
  '}',
  '',
].join('\n')
const next = source.slice(0, start) + data + source.slice(finish)
if (process.argv.includes('--check')) {
  if (next !== source) throw new Error('Stale Swift icon or UI showcase catalog')
} else if (next !== source) {
  const temp = destination + '.' + process.pid + '.tmp'
  writeFileSync(temp, next)
  renameSync(temp, destination)
}
