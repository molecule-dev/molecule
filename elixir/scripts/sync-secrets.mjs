/** Extract declaration metadata from source modules without accessing configured values. */
import assert from 'node:assert/strict'
import { globSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { formatJson } from '../reference/format.mjs'

const root = new URL('../../packages/api/', import.meta.url)
const target = new URL('../apps/molecule_core/priv/secret-definitions.json', import.meta.url)
const registry = new URL('core/secrets/src/registry.ts', root)
const { COMMON_SECRETS } = await import(registry)
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === '@molecule/api-secrets' && ctx.parentURL?.startsWith(root.href))
      return { url: registry.href, shortCircuit: true }
    return next(specifier, ctx)
  },
})
const providers = {}
for (const path of globSync('**/src/secrets.ts', { cwd: root }).sort()) {
  const file = new URL(path, root)
  const { name } = JSON.parse(readFileSync(new URL('../package.json', file), 'utf8'))
  const definitions = Object.values(await import(file))
    .filter(Array.isArray)
    .flat()
  assert(
    definitions.length && definitions.every((d) => typeof d.key === 'string' && !('value' in d)),
    name,
  )
  providers[name] = definitions
}
hooks.deregister()
const content = await formatJson(
  JSON.stringify({ common: Object.values(COMMON_SECRETS), providers }),
)
if (process.argv.includes('--check'))
  assert(readFileSync(target, 'utf8') === content, 'Stale secret definitions')
else writeFileSync(target, content)
console.log('Checked secret declarations for', Object.keys(providers).length, 'packages.')
