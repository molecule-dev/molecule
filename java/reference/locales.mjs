import { readFile } from 'node:fs/promises'
const { dependencies } = JSON.parse(
  await readFile(new URL('./package.json', import.meta.url), 'utf8'),
)
const prefix = '@molecule/api-locales-'
const bundles = {}
for (const [name, version] of Object.entries(dependencies)) {
  if (!name.startsWith(prefix)) continue
  const installed = JSON.parse(
    await readFile(new URL(`./node_modules/${name}/package.json`, import.meta.url), 'utf8'),
  )
  if (installed.version !== version) throw new Error(`Expected ${name}@${version}`)
  bundles[name.slice(prefix.length)] = await import(name)
}
process.stdout.write(JSON.stringify(bundles))
