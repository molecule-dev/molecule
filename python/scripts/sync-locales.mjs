/** Export the public TypeScript locale dictionaries into the Python distribution. */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'

const source = new URL('../../packages/api/locales/', import.meta.url)
const target = new URL('../src/molecule_api/locale_catalogs/', import.meta.url)
const check = process.argv.includes('--check')
const packageDirectories = (await readdir(source, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

if (!check) await mkdir(target, { recursive: true })
const unexpected = new Set((await readdir(target)).filter((file) => file.endsWith('.json')))
let bundles = 0
let messages = 0
for (const name of packageDirectories) {
  const index = await readFile(new URL(`${name}/src/index.ts`, source), 'utf8')
  const languages = [...index.matchAll(/^export \* from '\.\/([\w-]+)\.js'$/gm)]
    .map((entry) => entry[1])
    .filter((language) => language !== 'types')
    .sort()
  if (!languages.includes('en') || new Set(languages).size !== languages.length) {
    throw new Error(`Missing English translations or repeated export in ${name}`)
  }
  const entries = []
  for (const language of languages) {
    const url = new URL(`${name}/src/${language}.ts`, source)
    const exports = Object.entries(await import(url.href))
    if (exports.length !== 1)
      throw new Error(`Expected a single translation dictionary in ${url.pathname}`)
    const [identifier, dictionary] = exports[0]
    if (
      typeof dictionary !== 'object' ||
      dictionary === null ||
      Array.isArray(dictionary) ||
      !Object.values(dictionary).every((value) => typeof value === 'string')
    ) {
      throw new Error(`Expected a dictionary of translation strings in ${url.pathname}`)
    }
    entries.push(
      `  ${JSON.stringify(language)}: ${JSON.stringify({ export: identifier, messages: dictionary })}`,
    )
    messages += Object.keys(dictionary).length
  }
  const content = `{\n${entries.join(',\n')}\n}\n`
  const filename = `${name}.json`
  const url = new URL(filename, target)
  unexpected.delete(filename)
  if (check) {
    if ((await readFile(url, 'utf8')) !== content)
      throw new Error(`Stale Python locale catalog: ${filename}`)
  } else {
    await writeFile(url, content, 'utf8')
  }
  bundles += languages.length
}
if (unexpected.size)
  throw new Error(`Obsolete Python locale catalogs: ${[...unexpected].join(', ')}`)
console.log(
  `Checked ${packageDirectories.length} locale packages, ${bundles} dictionaries, and ${messages} messages.`,
)
