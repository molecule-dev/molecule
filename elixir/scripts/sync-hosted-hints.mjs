import assert from 'node:assert/strict'
import { glob, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { formatJson } from '../reference/format.mjs'
const ts = createRequire(new URL('../reference/package.json', import.meta.url))('typescript')
const root = new URL('../../packages/api/bonds/', import.meta.url)
const file = new URL('../apps/molecule_core/priv/hosted-hints.json', import.meta.url)
const services = {}
for await (const path of glob('**/molecule/src/{provider,classifier}.ts', { cwd: root })) {
  const source = ts.createSourceFile(
    path,
    await readFile(new URL(path, root), 'utf8'),
    ts.ScriptTarget.Latest,
  )
  for (const node of source.statements) {
    if (!ts.isVariableStatement(node)) continue
    for (const entry of node.declarationList.declarations) {
      if (entry.name.getText(source) !== 'HINTS') continue
      const name = path.split('/molecule/')[0].replaceAll('/', '-')
      assert(!services[name] && ts.isObjectLiteralExpression(entry.initializer), path)
      services[name] = Object.fromEntries(
        entry.initializer.properties.map((p) => {
          assert(
            ts.isPropertyAssignment(p) &&
              ts.isNumericLiteral(p.name) &&
              ts.isStringLiteralLike(p.initializer),
            path,
          )
          return [p.name.text, p.initializer.text]
        }),
      )
    }
  }
}
assert(services.uptime && services['ai-decisions'])
const output = await formatJson(
  JSON.stringify(
    Object.fromEntries(
      Object.keys(services)
        .sort()
        .map((k) => [k, services[k]]),
    ),
  ),
)
if (process.argv.includes('--check'))
  assert.equal(await readFile(file, 'utf8'), output, 'Hosted service hints are stale')
else await writeFile(file, output)
console.log('Checked', Object.keys(services).length, 'hosted service hint tables.')
