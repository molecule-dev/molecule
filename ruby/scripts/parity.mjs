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
const references = read(join(ruby, 'package.json')).dependencies
const locked = read(join(ruby, 'package-lock.json')).packages
const modes = new Set(['contract', 'local-live', 'published-npm'])
const packages = {}

/** A local workspace or a floating range cannot attest a published behavior. */
function verifyReference(name, version) {
  const entry = locked['node_modules/' + name]
  assert.equal(references[name], version, name + ' must pin the workspace version')
  assert.equal(entry?.version, version, name + ' lockfile drift')
  assert.equal(new URL(entry.resolved).origin, 'https://registry.npmjs.org', name)
  assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+=*$/, name)
  const installed = read(join(ruby, 'node_modules', name, 'package.json'))
  assert.equal(installed.name, name)
  assert.equal(installed.version, version, name + ' installed version drift')
}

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
    const compared = port.checks.some((check) => check.mode === 'published-npm')
    if (port.status === 'verified') assert(compared, name + ' needs a published comparison')
    if (compared) verifyReference(name, version)
    for (const file of port.implementation) {
      assert(/^lib\/[\w/-]+\.rb$/.test(file) && statSync(join(ruby, file)).isFile(), file)
    }
    for (const check of port.checks) {
      assert(
        /^test\/[\w/-]+_test\.rb$/.test(check.path) && statSync(join(ruby, check.path)).isFile(),
        name,
      )
      assert(/^\w+#test_\w+$/.test(check.case) && modes.has(check.mode), name)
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
