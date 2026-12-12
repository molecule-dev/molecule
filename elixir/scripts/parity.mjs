import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { formatJson } from '../reference/format.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'))
const evidence = read('elixir/parity-evidence.json')
const reference = read('elixir/reference/package.json').dependencies
const patterns = read('package.json')
  .workspaces.filter((p) => p.startsWith('packages/api/'))
  .map((p) => p + '/package.json')
const packages = {}
const temp = mkdtempSync(join(tmpdir(), 'exunit-'))
const output = join(temp, 'results')
let passed
try {
  execFileSync('mix', ['test', '--warnings-as-errors'], {
    cwd: join(root, 'elixir'),
    stdio: 'inherit',
    env: { ...process.env, MOLECULE_LIVE: '1', MOLECULE_EXUNIT_RESULTS: output },
  })
  passed = readFileSync(output, 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => JSON.parse(line))
} finally {
  rmSync(temp, { recursive: true, force: true })
}
for (const path of globSync(patterns, { cwd: root }).sort()) {
  const pkg = read(path)
  const { name, version } = pkg
  assert(name.startsWith('@molecule/api-') && !packages[name], path)
  const dependencies = Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  })
    .filter((dep) => dep.startsWith('@molecule/api-'))
    .sort()
  const port = evidence[name]
  if (port) {
    assert(
      ['partial', 'verified'].includes(port.status) &&
        port.implementation.length &&
        port.checks.length,
      name,
    )
    if (port.pendingPublication) {
      assert.equal(port.status, 'partial', name)
      assert.equal(version, port.pendingPublication.source, name)
      assert.equal(reference[name], port.pendingPublication.npm, name)
      assert.notEqual(reference[name], version, name)
      assert.equal(
        read('elixir/reference/node_modules/' + name + '/package.json').version,
        reference[name],
        name,
      )
    } else {
      assert.equal(reference[name], version, name)
    }
    for (const file of port.implementation) {
      assert(
        /^elixir\/apps\/[\w-]+\/(lib|priv)\/[\w/-]+\.(ex|json)$/.test(file) &&
          statSync(join(root, file)).size > 0,
        file,
      )
    }
    for (const check of port.checks) {
      assert(
        passed.some((item) => item.path === check.path && item.case === check.case),
        'No passing ExUnit case for ' + name + ' ' + check.case,
      )
    }
  }
  packages[name] = {
    group: path.split('/')[2],
    source: path.slice(0, -13),
    version,
    dependencies,
    status: port?.status ?? 'unported',
    pendingPublication: port?.pendingPublication,
    evidence: port?.checks,
    implementation: port?.implementation,
  }
}
assert(Object.keys(packages).length)
for (const name of Object.keys(evidence)) assert(packages[name], name)
const manifest = {
  schemaVersion: 1,
  packages: Object.fromEntries(
    Object.keys(packages)
      .sort()
      .map((name) => [name, packages[name]]),
  ),
}
const content = await formatJson(JSON.stringify(manifest))
const target = join(root, 'elixir/parity.json')
if (process.argv.includes('--check'))
  assert(readFileSync(target, 'utf8') === content, 'Stale elixir/parity.json')
else writeFileSync(target, content)
console.log(
  Object.keys(packages).length,
  'API packages,',
  Object.values(packages).filter((p) => p.status === 'verified').length,
  'verified',
)
