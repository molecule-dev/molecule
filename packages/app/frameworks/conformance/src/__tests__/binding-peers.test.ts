import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

const bindings = ['react', 'vue', 'svelte', 'solid', 'angular']
const frameworksDir = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const typeOnlyPeers = ['auth', 'http', 'theme', 'ui', 'utilities'].map(
  (name) => `@molecule/app-${name}`,
)

it.each(bindings)('%s keeps type-only peers available without auto-installing them', (binding) => {
  const manifest: {
    peerDependencies: Record<string, string>
    peerDependenciesMeta: Record<string, { optional?: boolean }>
  } = JSON.parse(readFileSync(join(frameworksDir, binding, 'package.json'), 'utf8'))

  for (const peer of typeOnlyPeers) {
    expect(manifest.peerDependencies[peer], peer).toBeDefined()
    expect(manifest.peerDependenciesMeta[peer]?.optional, peer).toBe(true)
  }
})
