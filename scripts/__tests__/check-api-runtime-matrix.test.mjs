import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { cwd } from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import { classify, classifyAndPropagate, scan } from '../check-api-runtime-matrix.mjs'

describe('check-api-runtime-matrix ./express adapter isolation and propagation', () => {
  const dirs = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function makePkg(files) {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-matrix-test-'))
    dirs.push(dir)
    for (const [rel, content] of Object.entries(files)) {
      const target = join(dir, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content)
    }
    return join(dir, 'package.json')
  }

  it('classifies isolated ./express subpath independently while keeping root portable', () => {
    const manifestPath = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-resource-demo',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './express': { types: './dist/router.d.ts', import: './dist/router.js' },
        },
        files: ['dist', 'src/scaffold-router.ts'],
        peerDependencies: { express: '^5.0.0' },
      }),
      'src/index.ts': 'export const ok = Buffer.from("ok")\n',
      'src/router.ts':
        'import { Router } from "express"\nimport { ok } from "./index.js"\nexport const create = () => ({ router: Router(), ok })\n',
      'src/scaffold-router.ts':
        'import { create } from "@molecule/api-resource-demo/express"\nexport default create()\n',
    })

    const packages = new Map([scan(manifestPath)])
    classifyAndPropagate(packages)
    const entry = packages.get('@molecule/api-resource-demo')

    expect(entry.evidence.expressImports).toBeUndefined()
    expect(entry.evidence.expressSubpathFiles).toEqual(['src/router.ts'])
    expect(entry.evidence.scaffoldFiles).toEqual(['src/scaffold-router.ts'])
    expect(entry.runtimes['cloudflare-workers']).toBe('requires-node-compat')

    expect(entry.subpaths?.['./express']?.evidence.expressImports).toEqual(['express'])
    expect(entry.subpaths?.['./express']?.runtimes['cloudflare-workers']).toBe('unsupported')
  })

  it('propagates ./express subpath restrictions to downstream packages importing that subpath', () => {
    const providerManifest = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-resource-demo',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './express': { types: './dist/router.d.ts', import: './dist/router.js' },
        },
        peerDependencies: { express: '^5.0.0' },
      }),
      'src/index.ts': 'export const ok = Buffer.from("ok")\n',
      'src/router.ts': 'import { Router } from "express"\nexport const create = () => Router()\n',
    })
    const portableConsumer = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-portable-consumer',
        exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
      }),
      'src/index.ts': 'import { ok } from "@molecule/api-resource-demo"\nexport const x = ok\n',
    })
    const expressConsumer = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-express-consumer',
        exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
      }),
      'src/index.ts':
        'import { create } from "@molecule/api-resource-demo/express"\nexport const r = create()\n',
    })

    const packages = new Map([
      scan(providerManifest),
      scan(portableConsumer),
      scan(expressConsumer),
    ])
    classifyAndPropagate(packages)

    expect(packages.get('@molecule/api-portable-consumer').runtimes['cloudflare-workers']).toBe(
      'requires-node-compat',
    )
    expect(packages.get('@molecule/api-express-consumer').runtimes['cloudflare-workers']).toBe(
      'unsupported',
    )
  })

  it('keeps ./express subpath classification and consumer propagation even when root re-exports the adapter', () => {
    const leakyManifest = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-resource-leaky',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './express': { types: './dist/router.d.ts', import: './dist/router.js' },
        },
        peerDependencies: { express: '^5.0.0' },
      }),
      'src/index.ts': 'export * from "./router.js"\n',
      'src/router.ts': 'import { Router } from "express"\nexport const create = () => Router()\n',
    })
    const subpathConsumer = makePkg({
      'package.json': JSON.stringify({
        name: '@molecule/api-leaky-subpath-consumer',
        exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
      }),
      'src/index.ts':
        'import { create } from "@molecule/api-resource-leaky/express"\nexport const r = create()\n',
    })

    const packages = new Map([scan(leakyManifest), scan(subpathConsumer)])
    classifyAndPropagate(packages)

    const leaky = packages.get('@molecule/api-resource-leaky')
    expect(leaky.evidence.expressImports).toEqual(['express'])
    expect(leaky.evidence.expressSubpathFiles).toBeUndefined()
    expect(leaky.runtimes['cloudflare-workers']).toBe('unsupported')
    expect(leaky.subpaths?.['./express']?.evidence.expressImports).toEqual(['express'])
    expect(leaky.subpaths?.['./express']?.runtimes['cloudflare-workers']).toBe('unsupported')
    expect(classify('@molecule/api-resource-leaky', leaky, 'cloudflare-workers')).toBe(
      'unsupported',
    )

    // Downstream consumer importing `@molecule/api-resource-leaky/express` inherits `unsupported`.
    expect(
      packages.get('@molecule/api-leaky-subpath-consumer').runtimes['cloudflare-workers'],
    ).toBe('unsupported')

    // Relative manifest paths must produce the exact same classification as absolute paths (LOW 8).
    const relPackages = new Map([scan(relative(cwd(), leakyManifest))])
    classifyAndPropagate(relPackages)
    const relLeaky = relPackages.get('@molecule/api-resource-leaky')
    expect(relLeaky.evidence.expressImports).toEqual(['express'])
    expect(relLeaky.evidence.expressSubpathFiles).toBeUndefined()
    expect(relLeaky.runtimes['cloudflare-workers']).toBe('unsupported')
    expect(relLeaky.subpaths?.['./express']?.runtimes['cloudflare-workers']).toBe('unsupported')
  })

  it('keeps @molecule/api-resource-article and @molecule/api-resource-comment portable at root and unsupported on ./express', () => {
    for (const pkg of ['article', 'comment']) {
      const manifestPath = join(
        import.meta.dirname,
        `../../packages/api/resources/${pkg}/package.json`,
      )
      const packages = new Map([scan(manifestPath)])
      classifyAndPropagate(packages)
      const [name, entry] = [...packages.entries()][0]
      expect(entry.evidence.expressImports).toBeUndefined()
      expect(entry.evidence.expressSubpathFiles).toEqual(['src/router.ts'])
      expect(entry.runtimes['cloudflare-workers']).not.toBe('unsupported')
      expect(entry.subpaths?.['./express']?.evidence.expressImports).toEqual(['express'])
      expect(entry.subpaths?.['./express']?.runtimes['cloudflare-workers']).toBe('unsupported')
      expect(name).toBe(`@molecule/api-resource-${pkg}`)
    }
  })
})
