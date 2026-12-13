/**
 * The undeclared-import gate: every bare-specifier import in a package's
 * shipped source must be declared in its own package.json, or it breaks for
 * consumers on pnpm / Yarn PnP (npm workspaces hoist it and hide the gap).
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import semver from 'semver'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import {
  emitOptionsFor,
  extractImports,
  findOptionalPeersLoaded,
  findUndeclared,
  findUnresolvedTestImports,
  isTestFile,
  loadTimeImports,
  OPTIONAL_PEER_ENTRY_FILES,
  OPTIONAL_PEERS_SUPPLIED_ELSEWHERE,
  packageNameOf,
  scanFleet,
  scriptOf,
} from '../check-undeclared-imports.mjs'

describe('extractImports', () => {
  it('finds runtime and type-only imports, re-exports, dynamic import and require', () => {
    const src = [
      "import express, { Router } from 'express'",
      "import type { Request } from 'express-serve-static-core'",
      "import { type A, type B } from 'only-types'",
      "import { type C, d } from 'mixed'",
      "import 'side-effect'",
      "export * from 'reexported'",
      "export type { T } from 'reexported-types'",
      "const a = await import('dynamic')",
      "const b = require('required')",
      "type X = import('type-position').X",
      "declare module 'augmented' { interface Y { z: string } }",
    ].join('\n')
    expect(extractImports(src, 'x.ts')).toEqual([
      { specifier: 'express', typeOnly: false },
      { specifier: 'express-serve-static-core', typeOnly: true },
      { specifier: 'only-types', typeOnly: true },
      { specifier: 'mixed', typeOnly: false },
      { specifier: 'side-effect', typeOnly: false },
      { specifier: 'reexported', typeOnly: false },
      { specifier: 'reexported-types', typeOnly: true },
      { specifier: 'dynamic', typeOnly: false },
      { specifier: 'required', typeOnly: false },
      { specifier: 'type-position', typeOnly: true },
      { specifier: 'augmented', typeOnly: true },
    ])
  })

  it('ignores imports inside comments, JSDoc examples and template literals', () => {
    const src = [
      '/**',
      ' * @example',
      " * import { thing } from 'from-jsdoc'",
      ' */',
      "// import x from 'from-line-comment'",
      "const code = `import y from 'from-template'`",
    ].join('\n')
    expect(extractImports(src, 'x.ts')).toEqual([])
  })

  it('treats every import in a .d.ts as type-only and parses TSX', () => {
    expect(extractImports("import x from 'lib'", 'shim.d.ts')).toEqual([
      { specifier: 'lib', typeOnly: true },
    ])
    expect(
      extractImports("import { t } from 'i18n'\nconst el = <div>{t('k')}</div>", 'C.tsx'),
    ).toEqual([{ specifier: 'i18n', typeOnly: false }])
  })

  it("reads a Svelte or Vue component's script blocks, never its markup or comments", () => {
    const svelte = [
      '<script module lang="ts">',
      "  import type { Plan } from 'plans'",
      '</script>',
      '<script lang="ts">',
      "  import Chart from 'chart-lib'",
      '</script>',
      "<!-- <script>import x from 'commented-out'</script> -->",
      "<p>import y from 'markup-text'</p>",
    ].join('\n')
    expect(extractImports(svelte, 'Panel.svelte')).toEqual([
      { specifier: 'plans', typeOnly: true },
      { specifier: 'chart-lib', typeOnly: false },
    ])
    expect(
      extractImports(
        '<template><div /></template>\n<script setup lang="ts">\nimport { ref } from \'vue\'\n</script>',
        'A.vue',
      ),
    ).toEqual([{ specifier: 'vue', typeOnly: false }])
    expect(scriptOf("const a = '<script>'", 'a.ts')).toBe("const a = '<script>'")
  })
})

describe('packageNameOf', () => {
  it('maps specifiers to the package that must be declared', () => {
    expect(packageNameOf('express')).toBe('express')
    expect(packageNameOf('lodash/merge')).toBe('lodash')
    expect(packageNameOf('@molecule/app-i18n')).toBe('@molecule/app-i18n')
    expect(packageNameOf('@scope/pkg/sub/path.js')).toBe('@scope/pkg')
  })

  it('needs no declaration for relative paths, builtins and URL-like specifiers', () => {
    expect(packageNameOf('./local.js')).toBeNull()
    expect(packageNameOf('../up.js')).toBeNull()
    expect(packageNameOf('node:fs')).toBeNull()
    expect(packageNameOf('fs')).toBeNull()
    expect(packageNameOf('fs/promises')).toBeNull()
    expect(packageNameOf('virtual:pwa-register')).toBeNull()
  })

  it("needs no declaration for SvelteKit's $ aliases and Node's # subpath imports", () => {
    expect(packageNameOf('$app/navigation')).toBeNull()
    expect(packageNameOf('$lib/Article.svelte')).toBeNull()
    expect(packageNameOf('#lib/bonds/index.js')).toBeNull()
  })

  it('needs no declaration for a wildcard asset module, but a package wildcard names its package', () => {
    expect(packageNameOf('*.ttf')).toBeNull()
    expect(packageNameOf('*?raw')).toBeNull()
    expect(packageNameOf('some-lib/*')).toBe('some-lib')
    expect(packageNameOf('@scope/pkg/*')).toBe('@scope/pkg')
  })
})

describe('isTestFile', () => {
  it('skips tests and mocks, keeps shipped source', () => {
    expect(isTestFile('__tests__/a.ts')).toBe(true)
    expect(isTestFile('nested/__mocks__/b.ts')).toBe(true)
    expect(isTestFile('c.test.ts')).toBe(true)
    expect(isTestFile('d.spec.tsx')).toBe(true)
    expect(isTestFile('provider.ts')).toBe(false)
    expect(isTestFile('testing.ts')).toBe(false)
  })
})

describe('findUndeclared', () => {
  const pkg = {
    name: '@molecule/api-example',
    dependencies: { zod: '4.4.3' },
    peerDependencies: { '@molecule/api-logger': '^1.0.1' },
    optionalDependencies: { sharp: '0.34.0' },
    devDependencies: { express: '5.2.1', '@types/express-serve-static-core': '5.1.3' },
  }
  const imp = (specifier: string, typeOnly = false) => ({ specifier, typeOnly, file: 'src/a.ts' })

  it('accepts runtime imports from dependencies, peers and optional dependencies', () => {
    expect(
      findUndeclared(pkg, [imp('zod'), imp('@molecule/api-logger'), imp('sharp'), imp('./x.js')]),
    ).toEqual([])
  })

  it('accepts a self-import', () => {
    expect(findUndeclared(pkg, [imp('@molecule/api-example')])).toEqual([])
  })

  it('rejects a runtime import declared only as a devDependency', () => {
    expect(findUndeclared(pkg, [imp('express')])).toEqual([
      { name: 'express', typeOnly: false, files: ['src/a.ts'] },
    ])
  })

  it('accepts a type-only import from devDependencies or an @types package', () => {
    expect(
      findUndeclared(pkg, [imp('express', true), imp('express-serve-static-core', true)]),
    ).toEqual([])
  })

  it('rejects an import declared nowhere, merging files and type-onlyness', () => {
    expect(
      findUndeclared(pkg, [
        { specifier: 'uuid', typeOnly: true, file: 'src/b.ts' },
        { specifier: 'uuid', typeOnly: false, file: 'src/a.ts' },
      ]),
    ).toEqual([{ name: 'uuid', typeOnly: false, files: ['src/a.ts', 'src/b.ts'] }])
  })
})

describe('findUnresolvedTestImports', () => {
  const pkg = {
    name: '@molecule/app-example',
    devDependencies: { vitest: '4.1.4' },
    peerDependencies: { '@molecule/app-i18n': '^1.0.0' },
  }
  const imp = (specifier: string) => ({
    specifier,
    typeOnly: false,
    file: 'src/__tests__/a.test.ts',
  })
  const installed = (name: string) => name === 'react'

  it("accepts what the package declares, its @types, and what molecule's lock installs", () => {
    expect(
      findUnresolvedTestImports(
        { ...pkg, devDependencies: { ...pkg.devDependencies, '@types/node-fetch': '2.6.13' } },
        [
          imp('vitest'),
          imp('@molecule/app-i18n'),
          imp('node-fetch'),
          imp('react'),
          imp('./x.js'),
          imp('node:fs'),
        ],
        installed,
      ),
    ).toEqual([])
  })

  it('rejects a test import that only a parent workspace could install', () => {
    expect(
      findUnresolvedTestImports(pkg, [imp('axe-core'), imp('axe-core/locales/de.json')], installed),
    ).toEqual([{ name: 'axe-core', files: ['src/__tests__/a.test.ts'] }])
  })
})

describe('loadTimeImports', () => {
  it.each([
    'const core = require("@molecule/api-core"); module.exports = core;',
    'const core = __importStar(require("@molecule/api-core"));',
    'const core = await import("@molecule/api-core");',
  ])('rejects an optional peer loaded by an eager call: %s', (source) => {
    expect(loadTimeImports(source, 'built.mts')).toEqual(['@molecule/api-core'])
  })

  it('keeps feature-guarded and caught calls optional', () => {
    expect(
      loadTimeImports(
        [
          'if (enabled) require("feature");',
          'try { require("fallback") } catch {}',
          'const lazy = () => require("lazy");',
          'const optional = await import("optional").then(m => m, () => undefined);',
        ].join('\n'),
        'optional.ts',
      ),
    ).toEqual([])
  })

  it('respects a package that preserves unused value imports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verbatim-imports-'))
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
      )
      expect(
        loadTimeImports(
          "import { Shape } from 'runtime-peer'; export let shape: Shape",
          'index.ts',
          emitOptionsFor(dir),
        ),
      ).toEqual(['runtime-peer'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps what the emitted JavaScript loads and drops what the compiler elides', () => {
    const src = [
      "import { isConfigNotConfiguredError } from '@molecule/api-payments'",
      "import type { Plan } from 'type-only'",
      "import { Shape } from 'used-as-type-only'",
      "import 'side-effect'",
      "export * from 'star'",
      "export type { T } from 'reexported-types'",
      "const lazy = () => import('dynamic')",
      "const req = () => require('required')",
      '// import x from "in-a-comment"',
      'export const p: Shape = { plan: null as Plan | null, ok: isConfigNotConfiguredError }',
    ].join('\n')
    expect(loadTimeImports(src, 'bondAdapter.ts')).toEqual([
      '@molecule/api-payments',
      'side-effect',
      'star',
    ])
  })

  it('emits nothing for a .d.ts and adds the JSX runtime only when the package compiles JSX to it', () => {
    expect(loadTimeImports("import x from 'lib'\nexport { x }", 'shim.d.ts')).toEqual([])
    const tsx = 'export const El = () => <div />'
    expect(loadTimeImports(tsx, 'El.tsx')).toEqual([])
    expect(
      loadTimeImports(tsx, 'El.tsx', {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      }),
    ).toEqual(['react/jsx-runtime'])
  })

  it("reads the JSX settings from the package's own tsconfig", () => {
    const dir = mkdtempSync(join(tmpdir(), 'emit-options-'))
    try {
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{ // comments are allowed\n "compilerOptions": { "jsx": "react-jsx" } }',
      )
      expect(emitOptionsFor(dir).jsx).toBe(ts.JsxEmit.ReactJSX)
      expect(emitOptionsFor(join(dir, 'missing')).jsx).toBe(ts.JsxEmit.Preserve)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('findOptionalPeersLoaded', () => {
  // The shape of @molecule/api-payments-stripe 1.2.8: the implemented core is an optional peer
  // but bondAdapter.ts imports values from it, so an app installed without it crashes on start-up.
  const pkg = {
    name: '@molecule/api-payments-stripe',
    peerDependencies: { '@molecule/api-payments': '^1.1.0', '@molecule/api-jwt': '^1.0.1' },
    peerDependenciesMeta: {
      '@molecule/api-payments': { optional: true },
      '@molecule/api-jwt': { optional: true },
    },
  }
  const at = (file: string, text: string) =>
    loadTimeImports(text, file).map((specifier) => ({ specifier, file }))

  it('flags an optional peer the package loads on start-up', () => {
    const imports = [
      ...at('src/bondAdapter.ts', "import { resolve } from '@molecule/api-payments'\nresolve()"),
      ...at('src/types.ts', "import type { Plan } from '@molecule/api-payments'"),
    ]
    expect(findOptionalPeersLoaded(pkg, imports)).toEqual([
      { name: '@molecule/api-payments', files: ['src/bondAdapter.ts'] },
    ])
  })

  it('accepts an optional peer used only for types or loaded lazily', () => {
    const imports = [
      ...at('src/types.ts', "import type { Plan } from '@molecule/api-payments'"),
      ...at('src/auth.ts', "export const load = () => import('@molecule/api-jwt')"),
    ]
    expect(findOptionalPeersLoaded(pkg, imports)).toEqual([])
  })

  it('accepts the same import once the peer is required', () => {
    const required = { ...pkg, peerDependenciesMeta: { '@molecule/api-jwt': { optional: true } } }
    const imports = at('src/bondAdapter.ts', "import { r } from '@molecule/api-payments'\nr()")
    expect(findOptionalPeersLoaded(required, imports)).toEqual([])
  })

  it('keeps Expo streaming out of the browser and default HTTP entries', () => {
    const http = {
      name: '@molecule/app-http',
      peerDependencies: { expo: '53.0.27' },
      peerDependenciesMeta: { expo: { optional: true } },
      exports: {
        './streaming': {
          types: './dist/streaming.d.ts',
          browser: './dist/streaming.js',
          'react-native': './dist/streaming.native.js',
          default: './dist/streaming.js',
        },
      },
    }
    const native = at('src/streaming.native.ts', "export { fetch } from 'expo/fetch.js'")
    const browser = at('src/streaming.ts', "export * from './streaming.native.js'")

    expect(findOptionalPeersLoaded(http, native)).toEqual([])
    expect(findOptionalPeersLoaded(http, [...native, ...browser])).toEqual([
      { name: 'expo', files: ['src/streaming.native.ts'] },
    ])
  })

  it.each([
    {
      name: '@molecule/app-video',
      peer: 'react',
      nativeFile: 'src/native.ts',
      additionalExports: { './native': { import: './dist/native.js' } },
    },
    {
      name: '@molecule/app-video-player-react',
      peer: 'react-native',
      nativeFile: 'src/native.tsx',
      additionalExports: {},
    },
  ])('keeps $peer out of the default $name entry', (fixture) => {
    const { name, peer, nativeFile, additionalExports } = fixture
    const video = {
      name,
      peerDependencies: { [peer]: '*' },
      peerDependenciesMeta: { [peer]: { optional: true } },
      main: 'dist/index.js',
      exports: {
        '.': {
          browser: { default: './dist/index.js' },
          'react-native': { default: './dist/native.js' },
          import: './dist/index.js',
        },
        ...additionalExports,
      },
    }
    const native = at(nativeFile, `import '${peer}'`)
    const browser = at('src/index.ts', "export * from './native.js'")

    expect(findOptionalPeersLoaded(video, native)).toEqual([])
    expect(findOptionalPeersLoaded(video, [...native, ...browser])).toEqual([
      { name: peer, files: [nativeFile] },
    ])
  })

  it('accepts an optional peer only from the entry files listed for it', () => {
    const vue = {
      name: '@molecule/app-vue',
      peerDependencies: { vitest: '>=3.0.0', vue: '^3.4.20' },
      peerDependenciesMeta: { vitest: { optional: true } },
    }
    const setup = at(
      'src/testing/setup.ts',
      "import { afterEach } from 'vitest'\nafterEach(() => {})",
    )
    const other = at('src/plugin.ts', "import { vi } from 'vitest'\nvi.fn()")
    expect(findOptionalPeersLoaded(vue, setup)).toEqual([])
    expect(findOptionalPeersLoaded(vue, [...setup, ...other])).toEqual([
      { name: 'vitest', files: ['src/plugin.ts'] },
    ])
    expect(findOptionalPeersLoaded(vue, setup, OPTIONAL_PEERS_SUPPLIED_ELSEWHERE, {})).toEqual([
      { name: 'vitest', files: ['src/testing/setup.ts'] },
    ])
    expect(OPTIONAL_PEER_ENTRY_FILES['@molecule/app-vue'].vitest.reason).toMatch(/setupFiles/)
  })

  it('accepts React at the opt-in drag renderer entry and flags it at the package root', () => {
    const dragDrop = {
      name: '@molecule/app-drag-drop',
      peerDependencies: { react: '^18.0.0 || ^19.0.0' },
      peerDependenciesMeta: { react: { optional: true } },
    }
    const source = "import { createContext } from 'react'\ncreateContext(null)"
    const adapter = at('src/react.ts', source)
    const root = at('src/index.ts', source)

    expect(findOptionalPeersLoaded(dragDrop, adapter)).toEqual([])
    expect(findOptionalPeersLoaded(dragDrop, [...adapter, ...root])).toEqual([
      { name: 'react', files: ['src/index.ts'] },
    ])
  })

  it('covers the files an entry loads unless another file of the package loads them too', () => {
    const dragDrop = {
      name: '@molecule/app-drag-drop',
      peerDependencies: { react: '^18.0.0 || ^19.0.0' },
      peerDependenciesMeta: { react: { optional: true } },
    }
    const entry = at(
      'src/react.ts',
      "import { webScopedDragDrop } from './scoped-web.js'\nexport const renderer = webScopedDragDrop",
    )
    const helper = at(
      'src/scoped-web.ts',
      "import { useRef } from 'react'\nimport type { DragEndEvent } from './types.js'\nexport const webScopedDragDrop = useRef",
    )
    const root = at('src/index.ts', "export * from './provider.js'\nexport * from './types.js'")
    expect(findOptionalPeersLoaded(dragDrop, [...entry, ...helper, ...root])).toEqual([])

    const rootLoadsHelper = at('src/index.ts', "export * from './scoped-web.js'")
    expect(findOptionalPeersLoaded(dragDrop, [...entry, ...helper, ...rootLoadsHelper])).toEqual([
      { name: 'react', files: ['src/scoped-web.ts'] },
    ])

    const rootLoadsEntry = at('src/index.ts', "export * from './react.js'")
    const entryUsesReact = at(
      'src/react.ts',
      "import { createContext } from 'react'\nimport { webScopedDragDrop } from './scoped-web.js'\nexport const c = createContext(webScopedDragDrop)",
    )
    expect(
      findOptionalPeersLoaded(dragDrop, [...entryUsesReact, ...helper, ...rootLoadsEntry]),
    ).toEqual([{ name: 'react', files: ['src/react.ts', 'src/scoped-web.ts'] }])
  })

  it('exempts only a peer the ledger says is supplied some other way', () => {
    const native = {
      name: '@molecule/app-ui-react-native',
      peerDependencies: { 'react-native': '*', react: '^19.0.0' },
      peerDependenciesMeta: { 'react-native': { optional: true }, react: { optional: true } },
    }
    const imports = at(
      'src/Button.tsx',
      "import { View } from 'react-native'\nimport { useState } from 'react'\nexport const B = () => [View, useState]",
    )
    expect(findOptionalPeersLoaded(native, imports)).toEqual([
      { name: 'react', files: ['src/Button.tsx'] },
    ])
    expect(OPTIONAL_PEERS_SUPPLIED_ELSEWHERE['@molecule/app-ui-react-native']).toHaveProperty(
      'react-native',
    )
    expect(findOptionalPeersLoaded(native, imports, {})).toHaveLength(2)
  })
})

describe('scanFleet', () => {
  it('reports a package that loads an optional peer, from its own tsconfig emit', () => {
    const root = mkdtempSync(join(tmpdir(), 'optional-peer-fleet-'))
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    try {
      write(
        'packages/api/bonds/payments/stripe/package.json',
        JSON.stringify({
          name: '@molecule/api-payments-stripe',
          peerDependencies: { '@molecule/api-payments': '^1.1.0' },
          peerDependenciesMeta: { '@molecule/api-payments': { optional: true } },
        }),
      )
      write(
        'packages/api/bonds/payments/stripe/src/bondAdapter.ts',
        "import { resolve } from '@molecule/api-payments'\nexport const go = () => resolve()\n",
      )
      write(
        'packages/api/bonds/payments/fine/package.json',
        JSON.stringify({
          name: '@molecule/api-payments-fine',
          peerDependencies: { '@molecule/api-payments': '^1.1.0' },
          peerDependenciesMeta: { '@molecule/api-payments': { optional: true } },
        }),
      )
      write(
        'packages/api/bonds/payments/fine/src/types.ts',
        "import type { Plan } from '@molecule/api-payments'\nexport type P = Plan\n",
      )
      expect(scanFleet(root)).toEqual([
        {
          package: '@molecule/api-payments-stripe',
          dir: 'packages/api/bonds/payments/stripe',
          missing: [],
          optionalLoaded: [{ name: '@molecule/api-payments', files: ['src/bondAdapter.ts'] }],
          testUnresolved: [],
        },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("judges a component's script and each test against the package and molecule's lock", () => {
    const root = mkdtempSync(join(tmpdir(), 'undeclared-fleet-'))
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), text)
    }
    try {
      write(
        'package-lock.json',
        JSON.stringify({
          packages: { 'node_modules/react': {}, 'packages/app/kit/node_modules/jsdom': {} },
        }),
      )
      write(
        'packages/app/kit/package.json',
        JSON.stringify({ name: '@molecule/app-kit', private: true }),
      )
      write(
        'packages/app/kit/src/__tests__/a11y.test.ts',
        "import axe from 'axe-core'\nimport { JSDOM } from 'jsdom'\nimport React from 'react'\nexport { axe, JSDOM, React }\n",
      )
      write(
        'packages/app/features/panel-svelte/package.json',
        JSON.stringify({
          name: '@molecule/app-panel-svelte',
          peerDependencies: { svelte: '^5.0.0' },
        }),
      )
      write(
        'packages/app/features/panel-svelte/src/Panel.svelte',
        "<script lang=\"ts\">\n  import { mount } from 'svelte'\n  import Chart from 'chart-lib'\n</script>\n<Chart />\n",
      )
      expect(scanFleet(root)).toEqual([
        {
          package: '@molecule/app-panel-svelte',
          dir: 'packages/app/features/panel-svelte',
          missing: [{ name: 'chart-lib', typeOnly: false, files: ['src/Panel.svelte'] }],
          optionalLoaded: [],
          testUnresolved: [],
        },
        {
          package: '@molecule/app-kit',
          dir: 'packages/app/kit',
          missing: [],
          optionalLoaded: [],
          testUnresolved: [{ name: 'axe-core', files: ['src/__tests__/a11y.test.ts'] }],
        },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the fleet', () => {
  // Parses every source file across ~2,000 packages (~60s on a loaded CI runner; sized with 4x headroom).
  it(
    "declares every package its shipped source imports, loads no optional peer, and tests import only what molecule's lock installs",
    { timeout: 240_000 },
    () => {
      expect(scanFleet()).toEqual([])
    },
  )
})

describe('framework feature entry points', () => {
  const peers = ['@molecule/app-ai-chat', '@molecule/app-ai-models', '@molecule/app-push']
  const fleet =
    process.env.MOL_BINDING_TEST_ROOT ?? join(import.meta.dirname, '../../packages/app/frameworks')

  it('keeps React Native root exports consistent across its supported React bindings', () => {
    const pkg = JSON.parse(readFileSync(join(fleet, 'react-native/package.json'), 'utf8'))
    const range = pkg.peerDependencies['@molecule/app-react']
    expect(semver.intersects(range, '4.x')).toBe(false)
    expect(semver.intersects(range, '5.x')).toBe(true)
  })

  it.each(['react', 'vue', 'svelte', 'solid', 'angular'])(
    '%s can load its root without chat, model selection or push',
    (framework) => {
      const dir = join(fleet, framework)
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const optional = Object.fromEntries(peers.map((peer) => [peer, { optional: true }]))
      const src = join(dir, 'src')
      const emit = emitOptionsFor(dir)
      const imports = readdirSync(src, { recursive: true, encoding: 'utf8' })
        .filter((file) => /\.(?:ts|tsx|svelte)$/.test(file) && !isTestFile(file))
        .flatMap((file) => {
          const pathname = join(src, file)
          return loadTimeImports(readFileSync(pathname, 'utf8'), pathname, emit).map(
            (specifier) => ({
              specifier,
              file: 'src/' + file,
            }),
          )
        })

      // Mark the peers optional even on a pre-migration checkout, so this check
      // detects the root linkage that made marking them optional unsafe.
      expect(
        findOptionalPeersLoaded(
          {
            ...pkg,
            peerDependenciesMeta: { ...pkg.peerDependenciesMeta, ...optional },
          },
          imports,
        ),
      ).toEqual([])
      expect(pkg.peerDependenciesMeta).toMatchObject(optional)
      expect(imports.some((item) => item.specifier === peers[0])).toBe(true)
    },
    30_000,
  )
})
