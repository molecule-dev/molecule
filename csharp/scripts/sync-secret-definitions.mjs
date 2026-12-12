/** Extract literal configuration metadata only. Never import or execute a provider. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../reference/package.json', import.meta.url))
const JSON5 = require('json5')
const prettier = require('prettier')
const target = new URL('../Molecule.Core/BondSecretDefinitions.json', import.meta.url)
const { packages } = JSON.parse(readFileSync(new URL('../parity.json', import.meta.url), 'utf8'))
const definitions = {}
for (const [name, entry] of Object.entries(packages)) {
  if (entry.group !== 'bonds') continue
  const source = new URL('../../' + entry.source + '/src/secrets.ts', import.meta.url)
  if (!existsSync(source)) continue
  const text = readFileSync(source, 'utf8')
  const match = text.match(/: SecretDefinition\[\] = (\[[\s\S]*?\n\])/)
  if (!match) throw new Error('Unsupported declaration in ' + name)
  try {
    definitions[name] = JSON5.parse(match[1].replace(/'\s*\+\s*'/g, ''))
  } catch (e) {
    throw new Error('Invalid secret metadata in ' + name, { cause: e })
  }
}
const result = await prettier.format(JSON.stringify(definitions), {
  parser: 'json',
  printWidth: 100,
})
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== result)
    throw new Error(
      'Run node scripts/sync-secret-definitions.mjs to update the .NET secret metadata',
    )
} else writeFileSync(target, result)
console.log('Checked configuration metadata for ' + Object.keys(definitions).length + ' bonds.')
