import { readFile } from 'node:fs/promises'

const { dependencies } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url)))
const catalogs = {}
for (const name of Object.keys(dependencies).filter((key) =>
  key.startsWith('@molecule/api-locales-'),
)) {
  catalogs[name] = await import(name)
}
process.stdout.write(JSON.stringify(catalogs))
