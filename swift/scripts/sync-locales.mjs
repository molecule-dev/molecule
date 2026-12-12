import { LANGUAGE_DEFINITIONS } from '../../packages/app/features/i18n-default/src/languages.ts'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const source = resolve(import.meta.dirname, '../../packages/app/locales')
const target = resolve(import.meta.dirname, '../Sources/MoleculeCore/Resources/locales')
const packs = new Map()
const check = process.argv.includes('--check')
for (const dir of readdirSync(source).sort()) {
  const base = join(source, dir)
  const { name } = JSON.parse(readFileSync(join(base, 'package.json')))
  if (!name.startsWith('@molecule/app-locales-')) throw new Error(name)
  for (const file of readdirSync(join(base, 'src')).sort()) {
    if (!/^[a-z]{2,3}(-[A-Z]{2})?\.ts$/.test(file)) continue
    const language = file.slice(0, -3)
    const translations = (await import(join(base, 'src', file)))[language.replace('-', '')]
    if (
      !translations ||
      !Object.keys(translations).length ||
      Object.values(translations).some((v) => typeof v !== 'string')
    )
      throw new Error(join(base, file))
    if (!packs.has(language)) packs.set(language, {})
    packs.get(language)[name] = translations
  }
}
function sync(path, content) {
  if (!check) writeFileSync(path, content)
  else if (!existsSync(path) || readFileSync(path, 'utf8') !== content)
    throw new Error('Stale ' + path)
}
for (const [locale, pack] of packs)
  sync(join(target, locale + '.json'), JSON.stringify(pack, null, 2) + '\n')
for (const file of readdirSync(target))
  if (!packs.has(file.slice(0, -5))) throw new Error('Remove obsolete ' + file)
console.log(packs.size, 'locale packs')
const languages = LANGUAGE_DEFINITIONS.filter(({ code }) => packs.has(code))
if (languages.length !== packs.size) throw new Error('Missing language metadata')
sync(join(target, '../languages.json'), JSON.stringify(languages, null, 2) + '\n')
