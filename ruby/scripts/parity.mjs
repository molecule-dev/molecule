/** Inventory the API workspaces and require a named Minitest for every claim. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { format } from 'prettier'

const root = resolve(import.meta.dirname, '../..')
const ruby = join(root, 'ruby')
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const evidence = read(join(ruby, 'parity-evidence.json'))
const packages = {}
const workspaces = read(join(root, 'package.json')).workspaces.filter((p) =>
  p.startsWith('packages/api/'),
)
const sources = globSync(
  workspaces.map((p) => p + '/package.json'),
  { cwd: root },
).sort()
for (const path of sources) {
  const { name, version, dependencies, peerDependencies, optionalDependencies } = read(
    join(root, path),
  )
  assert(name.startsWith('@molecule/api-') && !packages[name], path)
  const source = path.slice(0, -'/package.json'.length)
  const cwd = join(root, source)
  const hash = createHash('sha256')
  for (const file of ['package.json', ...globSync('src/**/*', { cwd }).sort()]) {
    const absolute = join(cwd, file)
    if (statSync(absolute).isFile())
      hash.update(file).update('\0').update(readFileSync(absolute)).update('\0')
  }
  const port = evidence[name]
  if (port) {
    assert(
      ['partial', 'verified'].includes(port.status) &&
        port.implementation.length &&
        port.checks.length,
      name,
    )
    for (const file of port.implementation) {
      assert(/^lib\/[\w/-]+\.rb$/.test(file) && statSync(join(ruby, file)).isFile(), file)
    }
    for (const check of port.checks) {
      assert(
        /^test\/[\w/-]+_test\.rb$/.test(check.path) && statSync(join(ruby, check.path)).isFile(),
        name,
      )
      assert(/^\w+#test_\w+$/.test(check.case) && check.mode, name)
    }
  }
  packages[name] = {
    group: source.split('/')[2],
    source,
    version,
    sha256: hash.digest('hex'),
    dependencies: Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies })
      .filter((k) => k.startsWith('@molecule/api-'))
      .sort(),
    status: port?.status ?? 'unported',
  }
}
assert(sources.length)
for (const name of Object.keys(evidence)) assert(Object.hasOwn(packages, name), name)
const content = await format(JSON.stringify(packages), { parser: 'json', printWidth: 100 })
const path = join(ruby, 'parity.json')
if (process.argv.includes('--check'))
  assert(readFileSync(path, 'utf8') === content, 'Run node ruby/scripts/parity.mjs')
else writeFileSync(path, content)
for (const status of ['verified', 'partial', 'unported'])
  console.log(status, Object.values(packages).filter((p) => p.status === status).length)
