import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as standard from '../../packages/app/core/theme/src/themes.ts'
import * as glass from '../../packages/app/bonds/theme/css-variables-liquid-glass/src/themes.ts'
import { colorTokens } from '../../packages/app/bonds/ui/tailwind/src/tokens.generated.ts'
const path = resolve(import.meta.dirname, '../Sources/MoleculeCore/Resources/themes.json')
const data =
  JSON.stringify(
    {
      light: standard.lightTheme,
      dark: standard.darkTheme,
      glass: glass.lightTheme,
      glassDark: glass.darkTheme,
    },
    null,
    2,
  ) + '\n'
if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== data) throw new Error('Stale theme tokens')
} else writeFileSync(path, data)

const styles = resolve(import.meta.dirname, '../Sources/MoleculeUI/StyleAdapters.swift')
const source = readFileSync(styles, 'utf8')
const declaration = 'private static let rules: [String: Rule] = {'
const offset = source.indexOf(declaration)
const start = source.indexOf('      [\n', offset)
const end = source.indexOf('      ]\n      """#', start)
if (offset < 0 || start < 0 || end < 0 || !colorTokens.length)
  throw new Error('Missing palette token table')
const rows = colorTokens.map((token) => '        ' + JSON.stringify(token)).join(',\n')
if (rows.includes('"""#') || rows.includes('\\#(')) throw new Error('Invalid Swift literal')
const generated = source.slice(0, start) + '      [\n' + rows + '\n' + source.slice(end)
if (process.argv.includes('--check')) {
  if (source !== generated) throw new Error('Stale SwiftUI palette')
} else writeFileSync(styles, generated)
