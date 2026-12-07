/** Export each public TypeScript locale catalog into the Go runtime. */

import { readFile, readdir } from 'node:fs/promises'
import { syncData } from './sync-data.mjs'

const source = new URL('../../packages/api/locales/', import.meta.url)
const target = new URL('../locales/data/', import.meta.url)
const directories = (await readdir(source, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

let bundles = 0
let messages = 0
for (const name of directories) {
  const index = await readFile(new URL(`${name}/src/index.ts`, source), 'utf8')
  const languages = [...index.matchAll(/^export \* from '\.\/([\w-]+)\.js'$/gm)]
    .map((entry) => entry[1])
    .filter((language) => language !== 'types')
    .sort()
  if (!languages.includes('en') || new Set(languages).size !== languages.length) {
    throw new Error(`Missing English translations or repeated export in ${name}`)
  }
  const lines = []
  for (const language of languages) {
    const url = new URL(`${name}/src/${language}.ts`, source)
    const exports = Object.entries(await import(url.href))
    if (exports.length !== 1) {
      throw new Error(`Expected one locale export in ${url.pathname}`)
    }
    const [identifier, dictionary] = exports[0]
    if (
      !dictionary ||
      typeof dictionary !== 'object' ||
      Array.isArray(dictionary) ||
      !Object.values(dictionary).every((value) => typeof value === 'string')
    ) {
      throw new Error(`Expected a translation dictionary in ${url.pathname}`)
    }
    const bundle = { export: identifier, messages: dictionary }
    lines.push(`  ${JSON.stringify(language)}: ${JSON.stringify(bundle)}`)
    messages += Object.keys(dictionary).length
  }
  await syncData(new URL(`${name}.json`, target), `{\n${lines.join(',\n')}\n}\n`)
  bundles += languages.length
}
const expected = new Set(directories.map((name) => `${name}.json`))
const obsolete = (await readdir(target)).filter(
  (file) => file.endsWith('.json') && !expected.has(file),
)
if (obsolete.length > 0) {
  throw new Error(`Obsolete Go locale catalogs: ${obsolete.join(', ')}`)
}
console.log(
  `Checked ${directories.length} locale packages, ${bundles} dictionaries, and ${messages} messages.`,
)
