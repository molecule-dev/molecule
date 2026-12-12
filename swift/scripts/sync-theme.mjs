import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as standard from '../../packages/app/core/theme/src/themes.ts'
import * as glass from '../../packages/app/bonds/theme/css-variables-liquid-glass/src/themes.ts'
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
