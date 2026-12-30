import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import {
  analyzePackageIndex,
  checkPackageDocsQuality,
  DEFAULT_MAX_EXAMPLE_CHARS,
} from '../check-package-docs-quality.mjs'

const SCRIPT = join(import.meta.dirname, '..', 'check-package-docs-quality.mjs')
const tempRoots = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function makeWorkspace(packages, { sizeAllowlist, emDashAllowlist } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pkg-docs-quality-'))
  tempRoots.push(root)
  mkdirSync(join(root, 'scripts'), { recursive: true })
  if (sizeAllowlist !== undefined) {
    writeFileSync(
      join(root, 'scripts', 'doc-quickstart-size-allowlist.json'),
      JSON.stringify(sizeAllowlist, null, 2) + '\n',
    )
  }
  if (emDashAllowlist !== undefined) {
    writeFileSync(
      join(root, 'scripts', 'doc-emdash-allowlist.json'),
      JSON.stringify(emDashAllowlist, null, 2) + '\n',
    )
  }
  for (const pkg of packages) {
    const dir = join(root, pkg.rel)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: pkg.name, version: '1.0.0', ...(pkg.manifest ?? {}) }, null, 2) + '\n',
    )
    if (pkg.indexSource !== null) {
      writeFileSync(join(dir, 'src', 'index.ts'), pkg.indexSource)
    }
    if (pkg.extraFiles) {
      for (const [relFile, content] of Object.entries(pkg.extraFiles)) {
        const absFile = join(dir, relFile)
        mkdirSync(dirname(absFile), { recursive: true })
        writeFileSync(absFile, content)
      }
    }
  }
  return root
}

function initGitRepo(root) {
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('add', '.')
  git('commit', '-qm', 'initial')
  return git
}

function runGate(root, extraArgs = [], envOverrides) {
  const baseEnv = { ...process.env }
  for (const key of [
    'CI',
    'GITHUB_ACTIONS',
    'GITHUB_EVENT_NAME',
    'GITHUB_EVENT_BEFORE',
    'GITHUB_BASE_REF',
    'GITHUB_SHA',
    'MOL_INDEX_REPO',
  ]) {
    delete baseEnv[key]
  }
  return spawnSync('node', [SCRIPT, '--root', root, ...extraArgs], {
    encoding: 'utf8',
    env: envOverrides ? { ...baseEnv, ...envOverrides } : baseEnv,
  })
}

describe('check-package-docs-quality', () => {
  it('passes valid TS, TSX, and non-TS framework examples within budget', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/sample',
        name: '@molecule/api-sample',
        indexSource: `/**
 * Sample API core package.
 *
 * @example
 * \`\`\`typescript
 * import { createSample } from '@molecule/api-sample'
 *
 * const item = createSample({ id: '1', tags: ['a', 'b'] })
 * const clone = { ...item, active: true }
 * console.log(clone.id)
 * \`\`\`
 *
 * @module
 */

export const createSample = (input: { id: string; tags: string[] }) => input
`,
      },
      {
        rel: 'packages/app/features/sample-react',
        name: '@molecule/app-sample-react',
        indexSource: `/**
 * Sample React feature component.
 *
 * @example
 * \`\`\`tsx
 * import { SampleCard } from '@molecule/app-sample-react'
 *
 * export function Example() {
 *   return (
 *     <>
 *       <SampleCard title="Hello" />
 *       <SampleCard title="World" />
 *     </>
 *   )
 * }
 * \`\`\`
 *
 * @module
 */

export const SampleCard = () => null
`,
      },
      {
        rel: 'packages/app/features/sample-svelte',
        name: '@molecule/app-sample-svelte',
        indexSource: `/**
 * Sample Svelte feature component.
 *
 * @example
 * \`\`\`svelte
 * <script lang="ts">
 *   import { SampleCard } from '@molecule/app-sample-svelte'
 * </script>
 *
 * <SampleCard title="Hello" />
 * \`\`\`
 *
 * @module
 */

export const SampleCard = {}
`,
      },
      {
        rel: 'packages/app/locales/sample',
        name: '@molecule/app-locales-sample',
        indexSource: `export const en = { title: 'Sample' }\n`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('3 package(s)')
  })

  it('fails closed (exit 1) when zero files are checked', () => {
    const root = makeWorkspace([])
    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('found 0 non-locale package')

    const reportRes = runGate(root, [])
    expect(reportRes.status).toBe(1)
    expect(reportRes.stderr).toContain('found 0 non-locale package')
  })

  it('rejects a package missing a module-level @example', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/no-ex',
        name: '@molecule/api-no-ex',
        indexSource: `/**
 * Package without any example.
 *
 * @module
 */
export const value = 1
`,
      },
    ])
    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('missing a module-level @example')
  })

  it('rejects a method-level @example masquerading as module usage', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/method-only',
        name: '@molecule/api-method-only',
        indexSource: `/**
 * Package with a module comment but no module example.
 *
 * @module
 */

/**
 * Helper function with its own example.
 *
 * @example
 * \`\`\`ts
 * helper()
 * \`\`\`
 */
export function helper(): void {}
`,
      },
      {
        rel: 'packages/api/core/missing-module-tag',
        name: '@molecule/api-missing-module-tag',
        indexSource: `/**
 * Top comment with an example but missing the module tag.
 *
 * @example
 * \`\`\`ts
 * export const x = 1
 * \`\`\`
 */
export const x = 1
`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('packages/api/core/method-only/src/index.ts')
    expect(res.stderr).toContain('method-level @example')
    expect(res.stderr).toContain('packages/api/core/missing-module-tag/src/index.ts')
  })

  it('rejects an empty @example tag and unclosed code fences', () => {
    const emptyTag = analyzePackageIndex(
      `/**
 * Empty example package.
 *
 * @example
 *
 * @module
 */
export const a = 1
`,
      { pkgRel: 'packages/api/core/empty-tag' },
    )
    expect(emptyTag.problems.some((p) => p.includes('empty @example'))).toBe(true)

    const emptyFence = analyzePackageIndex(
      `/**
 * Empty fence package.
 *
 * @example
 * \`\`\`ts
 * \`\`\`
 *
 * @module
 */
export const a = 1
`,
      { pkgRel: 'packages/api/core/empty-fence' },
    )
    expect(emptyFence.problems.some((p) => p.includes('empty @example'))).toBe(true)

    const unclosed = analyzePackageIndex(
      `/**
 * Unclosed fence package.
 *
 * @example
 * \`\`\`ts
 * const x = 1
 *
 * @module
 */
export const a = 1
`,
      { pkgRel: 'packages/api/core/unclosed' },
    )
    expect(unclosed.problems.some((p) => p.includes('unclosed'))).toBe(true)
  })

  it('rejects syntax-broken TS and TSX first examples including invalid placeholders and bare adjacent JSX', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/bad-stub',
        name: '@molecule/api-bad-stub',
        indexSource: `/**
 * Broken stub example.
 *
 * @example
 * \`\`\`typescript
 * import { send } from '@molecule/api-bad-stub'
 * await send({ ... })
 * \`\`\`
 *
 * @module
 */
export const send = async (_x: unknown) => {}
`,
      },
      {
        rel: 'packages/app/features/bad-jsx-react',
        name: '@molecule/app-bad-jsx-react',
        indexSource: `/**
 * Broken adjacent JSX example.
 *
 * @example
 * \`\`\`tsx
 * import { Badge } from '@molecule/app-bad-jsx-react'
 * <Badge label="A" />
 * <Badge label="B" />
 * \`\`\`
 *
 * @module
 */
export const Badge = () => null
`,
      },
      {
        rel: 'packages/app/features/jsx-in-ts-fence',
        name: '@molecule/app-jsx-in-ts-fence',
        indexSource: `/**
 * JSX written in a plain ts fence instead of tsx.
 *
 * @example
 * \`\`\`ts
 * export function Demo() {
 *   return <div />
 * }
 * \`\`\`
 *
 * @module
 */
export const Demo = () => null
`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('packages/api/core/bad-stub/src/index.ts')
    expect(res.stderr).toContain('packages/app/features/bad-jsx-react/src/index.ts')
    expect(res.stderr).toContain('packages/app/features/jsx-in-ts-fence/src/index.ts')
  })

  // Spawns multiple node check-package-docs-quality subprocesses against temp workspaces (~2.7s on CI).
  it(
    'enforces the 900-char size cap and shrink-only allowlist ratchet',
    { timeout: 20_000 },
    () => {
      const longBody = Array.from(
        { length: 30 },
        (_, i) => `const value${i} = 'item-${i}-payload'`,
      ).join('\n * ')
      const bigSource = `/**
 * Oversized example package.
 *
 * @example
 * \`\`\`ts
 * ${longBody}
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const smallSource = `/**
 * Compact example package.
 *
 * @example
 * \`\`\`ts
 * const value = 1
 * console.log(value)
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const bigChars = analyzePackageIndex(bigSource, {
        pkgRel: 'packages/api/core/big',
      }).firstExampleChars
      expect(bigChars).toBeGreaterThan(DEFAULT_MAX_EXAMPLE_CHARS)

      // 1. Oversized package NOT on allowlist fails.
      const rootUnlisted = makeWorkspace([
        { rel: 'packages/api/core/big', name: '@molecule/api-big', indexSource: bigSource },
      ])
      expect(runGate(rootUnlisted, ['--check']).status).toBe(1)

      // 2. Oversized package ON allowlist at exact size passes.
      const rootListed = makeWorkspace(
        [{ rel: 'packages/api/core/big', name: '@molecule/api-big', indexSource: bigSource }],
        { sizeAllowlist: { 'packages/api/core/big': bigChars } },
      )
      expect(runGate(rootListed, ['--check']).status).toBe(0)

      // 3. Oversized package that GREW beyond allowlist cap fails.
      const rootGrew = makeWorkspace(
        [{ rel: 'packages/api/core/big', name: '@molecule/api-big', indexSource: bigSource }],
        { sizeAllowlist: { 'packages/api/core/big': bigChars - 1 } },
      )
      const grewRes = runGate(rootGrew, ['--check'])
      expect(grewRes.status).toBe(1)
      expect(grewRes.stderr).toContain('grew from')

      // 4. Allowlist bloat: package already <= 900 chars still listed fails.
      const rootBloat = makeWorkspace(
        [{ rel: 'packages/api/core/small', name: '@molecule/api-small', indexSource: smallSource }],
        { sizeAllowlist: { 'packages/api/core/small': 1100 } },
      )
      const bloatRes = runGate(rootBloat, ['--check'])
      expect(bloatRes.status).toBe(1)
      expect(bloatRes.stderr).toContain('allowlist bloat')

      // 5. Invalid allowlist entry (<= 900) and stale allowlist entry fail.
      const rootInvalid = makeWorkspace(
        [{ rel: 'packages/api/core/small', name: '@molecule/api-small', indexSource: smallSource }],
        { sizeAllowlist: { 'packages/api/core/small': 850, 'packages/api/core/deleted': 1200 } },
      )
      const invalidRes = runGate(rootInvalid, ['--check'])
      expect(invalidRes.status).toBe(1)
      expect(invalidRes.stderr).toContain('invalid entry')
      expect(invalidRes.stderr).toContain('stale entry')
    },
  )

  it('rejects em-dashes in module summaries and @example blocks and enforces shrink-only em-dash baseline', () => {
    const withEmDash = `/**
 * Summary with an em-dash \u2014 disallowed.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
    const clean = `/**
 * Clean summary without disallowed punctuation.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
    const rootBad = makeWorkspace([
      { rel: 'packages/api/core/em', name: '@molecule/api-em', indexSource: withEmDash },
    ])
    const badRes = runGate(rootBad, ['--check'])
    expect(badRes.status).toBe(1)
    expect(badRes.stderr).toContain('em-dash')

    const rootCleanStale = makeWorkspace(
      [{ rel: 'packages/api/core/em', name: '@molecule/api-em', indexSource: clean }],
      { emDashAllowlist: { 'packages/api/core/em': 1 } },
    )
    const staleRes = runGate(rootCleanStale, ['--check'])
    expect(staleRes.status).toBe(1)
    expect(staleRes.stderr).toContain('allowlist bloat')
  })

  it('supports checking explicit target files via --check <files>', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/good',
        name: '@molecule/api-good',
        indexSource: `/**
 * Good package.
 *
 * @example
 * \`\`\`ts
 * const x = 1
 * \`\`\`
 *
 * @module
 */
export const x = 1
`,
      },
      {
        rel: 'packages/api/core/bad',
        name: '@molecule/api-bad',
        indexSource: `export const x = 1\n`,
      },
    ])

    const okResult = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/good/src/index.ts'],
    })
    expect(okResult.filesChecked).toBe(1)
    expect(okResult.problems).toEqual([])

    const failResult = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/bad'],
    })
    expect(failResult.filesChecked).toBe(1)
    expect(failResult.problems).toHaveLength(1)
  })

  it('rejects comment-only executable examples and unsupported fence languages', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/comment-ts',
        name: '@molecule/api-comment-ts',
        indexSource: `/**
 * Comment-only TS example.
 *
 * @example
 * \`\`\`typescript
 * // TODO: call the API here
 * /* another comment *\\/
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/app/features/comment-svelte',
        name: '@molecule/app-comment-svelte',
        indexSource: `/**
 * Comment-only Svelte example.
 *
 * @example
 * \`\`\`svelte
 * <!-- just a comment -->
 * <script lang="ts">
 *   // no statements
 * </script>
 * \`\`\`
 *
 * @module
 */
export const Card = {}
`,
      },
      {
        rel: 'packages/api/core/comment-bash',
        name: '@molecule/api-comment-bash',
        indexSource: `/**
 * Comment-only shell example.
 *
 * @example
 * \`\`\`bash
 * # run this later
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/bad-lang',
        name: '@molecule/api-bad-lang',
        indexSource: `/**
 * Unsupported fence language.
 *
 * @example
 * \`\`\`typescript-react
 * export const x = 1
 * \`\`\`
 *
 * @module
 */
export const x = 1
`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('packages/api/core/comment-ts/src/index.ts')
    expect(res.stderr).toContain('contains only comments')
    expect(res.stderr).toContain('packages/app/features/comment-svelte/src/index.ts')
    expect(res.stderr).toContain('packages/api/core/comment-bash/src/index.ts')
    expect(res.stderr).toContain('packages/api/core/bad-lang/src/index.ts')
    expect(res.stderr).toContain('unsupported code fence language "typescript-react"')
  })

  it('validates subsequent @example blocks for syntax errors and comment-only content', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/bad-second',
        name: '@molecule/api-bad-second',
        indexSource: `/**
 * Valid first example, broken second and third examples.
 *
 * @example
 * \`\`\`ts
 * import { createThing } from '@molecule/api-bad-second'
 * createThing()
 * \`\`\`
 *
 * @example
 * \`\`\`ts
 * import { createThing } from '@molecule/api-bad-second'
 * createThing({ ... })
 * \`\`\`
 *
 * @example
 * \`\`\`ts
 * // comment-only third example
 * \`\`\`
 *
 * @module
 */
export const createThing = () => ({})
`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('@example #2 (ts) fails standalone syntax parsing')
    expect(res.stderr).toContain('@example #3 (ts) contains only comments')
  })

  it('verifies self-package named, default, and subpath imports against real exports', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/reexporter',
        name: '@molecule/api-reexporter',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './express': { types: './dist/express.d.ts', import: './dist/express.js' },
          },
        },
        extraFiles: {
          'src/helper.ts': `export function helperFn() { return 1 }\nexport type HelperOpts = { id: string }\n`,
          'src/express.ts': `export function createRouter() { return {} }\n`,
        },
        indexSource: `/**
 * Package importing valid re-exported and subpath symbols.
 *
 * @example
 * \`\`\`ts
 * import { helperFn, type HelperOpts } from '@molecule/api-reexporter'
 * import { createRouter } from '@molecule/api-reexporter/express'
 *
 * const opts: HelperOpts = { id: String(helperFn()) }
 * console.log(opts, createRouter())
 * \`\`\`
 *
 * @module
 */
export * from './helper.js'
`,
      },
      {
        rel: 'packages/api/core/bad-import',
        name: '@molecule/api-bad-import',
        indexSource: `/**
 * Package importing a symbol it does not export.
 *
 * @example
 * \`\`\`ts
 * import { realFn, ghostFn } from '@molecule/api-bad-import'
 * realFn()
 * ghostFn()
 * \`\`\`
 *
 * @example
 * \`\`\`ts
 * import MissingDefault from '@molecule/api-bad-import'
 * import { anything } from '@molecule/api-bad-import/nonexistent'
 * console.log(MissingDefault, anything)
 * \`\`\`
 *
 * @module
 */
export const realFn = () => 1
`,
      },
    ])

    const okOnly = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/reexporter'],
      baseRef: null,
    })
    expect(okOnly.problems).toEqual([])

    const badOnly = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/bad-import'],
      baseRef: null,
    })
    expect(badOnly.problems.some((p) => p.includes('nonexistent symbol "ghostFn"'))).toBe(true)
    expect(badOnly.problems.some((p) => p.includes('default import "MissingDefault"'))).toBe(true)
    expect(
      badOnly.problems.some((p) =>
        p.includes('unknown self-package subpath "@molecule/api-bad-import/nonexistent"'),
      ),
    ).toBe(true)
  })

  it('rejects em-dashes in @remarks blocks', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/remarks-em',
        name: '@molecule/api-remarks-em',
        indexSource: `/**
 * Clean summary.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @remarks
 * - Note with a disallowed em-dash \u2014 should fail.
 *
 * @module
 */
export const ok = true
`,
      },
    ])

    const res = runGate(root, ['--check'])
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('em-dash')
    expect(res.stderr).toContain('@remarks')
  })

  // Initializes temp git repos and spawns multiple check-package-docs-quality --base subprocesses (~3.4s on CI).
  it(
    'enforces monotonic allowlist shrinking against git base revision (no growth or re-entry)',
    { timeout: 20_000 },
    () => {
      const longBody = (count) =>
        Array.from({ length: count }, (_, i) => `const value${i} = 'item-${i}-payload'`).join(
          '\n * ',
        )
      const makeBig = (count) => `/**
 * Oversized example package.
 *
 * @example
 * \`\`\`ts
 * ${longBody(count)}
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const smallSource = `/**
 * Small clean package.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const big30 = makeBig(30)
      const big30Chars = analyzePackageIndex(big30, {
        pkgRel: 'packages/api/core/big',
      }).firstExampleChars
      expect(big30Chars).toBeGreaterThan(DEFAULT_MAX_EXAMPLE_CHARS)

      const root = makeWorkspace(
        [
          { rel: 'packages/api/core/big', name: '@molecule/api-big', indexSource: big30 },
          { rel: 'packages/api/core/other', name: '@molecule/api-other', indexSource: smallSource },
        ],
        {
          sizeAllowlist: { 'packages/api/core/big': big30Chars },
          emDashAllowlist: {},
        },
      )
      initGitRepo(root)

      // Baseline passes with auto-detected HEAD.
      expect(runGate(root, ['--check']).status).toBe(0)

      // 1. Raising an existing cap in doc-quickstart-size-allowlist.json fails vs HEAD.
      const big35 = makeBig(35)
      const big35Chars = analyzePackageIndex(big35, {
        pkgRel: 'packages/api/core/big',
      }).firstExampleChars
      writeFileSync(join(root, 'packages/api/core/big/src/index.ts'), big35)
      writeFileSync(
        join(root, 'scripts/doc-quickstart-size-allowlist.json'),
        JSON.stringify({ 'packages/api/core/big': big35Chars }, null, 2) + '\n',
      )
      const grewCapRes = runGate(root, ['--check', '--base', 'HEAD'])
      expect(grewCapRes.status).toBe(1)
      expect(grewCapRes.stderr).toContain('allowlist growth vs HEAD')
      expect(grewCapRes.stderr).toContain('cap increased')

      // 2. Adding a previously-unlisted package into either allowlist fails vs HEAD.
      writeFileSync(join(root, 'packages/api/core/big/src/index.ts'), big30)
      writeFileSync(join(root, 'packages/api/core/other/src/index.ts'), big30)
      writeFileSync(
        join(root, 'scripts/doc-quickstart-size-allowlist.json'),
        JSON.stringify(
          { 'packages/api/core/big': big30Chars, 'packages/api/core/other': big30Chars },
          null,
          2,
        ) + '\n',
      )
      const addedKeyRes = runGate(root, ['--check', '--base=HEAD'])
      expect(addedKeyRes.status).toBe(1)
      expect(addedKeyRes.stderr).toContain(
        'allowlist growth vs HEAD: added "packages/api/core/other"',
      )

      // 3. Adding an em-dash entry into doc-emdash-allowlist.json also fails vs HEAD.
      writeFileSync(join(root, 'packages/api/core/other/src/index.ts'), smallSource)
      writeFileSync(
        join(root, 'scripts/doc-quickstart-size-allowlist.json'),
        JSON.stringify({ 'packages/api/core/big': big30Chars }, null, 2) + '\n',
      )
      writeFileSync(
        join(root, 'packages/api/core/other/src/index.ts'),
        smallSource.replace('Small clean package.', 'Small package \u2014 with dash.'),
      )
      writeFileSync(
        join(root, 'scripts/doc-emdash-allowlist.json'),
        JSON.stringify({ 'packages/api/core/other': 1 }, null, 2) + '\n',
      )
      const addedEmRes = runGate(root, ['--check', '--base=HEAD'])
      expect(addedEmRes.status).toBe(1)
      expect(addedEmRes.stderr).toContain('doc-emdash-allowlist.json: allowlist growth vs HEAD')

      // 4. Shrinking/removing an entry passes vs HEAD.
      writeFileSync(join(root, 'packages/api/core/big/src/index.ts'), smallSource)
      writeFileSync(join(root, 'packages/api/core/other/src/index.ts'), smallSource)
      writeFileSync(join(root, 'scripts/doc-quickstart-size-allowlist.json'), '{}\n')
      writeFileSync(join(root, 'scripts/doc-emdash-allowlist.json'), '{}\n')
      const shrunkRes = runGate(root, ['--check', '--base=HEAD'])
      expect(shrunkRes.status, shrunkRes.stderr).toBe(0)

      // 5. Explicit invalid --base fails closed.
      const badBaseRes = runGate(root, ['--check', '--base=nonexistent-commit-ref'])
      expect(badBaseRes.status).toBe(1)
      expect(badBaseRes.stderr).toContain('names no commit')
    },
  )

  it('rejects fabricated .js subpath aliases and nonexistent wildcard targets against package.json exports', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/subpath-strict',
        name: '@molecule/api-subpath-strict',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './billing': { types: './dist/billing.d.ts', import: './dist/billing.js' },
            './optional/*.js': {
              types: './dist/optional/*.d.ts',
              import: './dist/optional/*.js',
            },
          },
        },
        extraFiles: {
          'src/billing.ts': `export function setupBilling() { return true }\n`,
          'src/optional/real.ts': `export function setupReal() { return true }\n`,
        },
        indexSource: `/**
 * Strict subpath export package.
 *
 * @example
 * \`\`\`ts
 * import { setupBilling } from '@molecule/api-subpath-strict/billing'
 * import { setupReal } from '@molecule/api-subpath-strict/optional/real.js'
 * console.log(setupBilling(), setupReal())
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/subpath-bad-alias',
        name: '@molecule/api-subpath-bad-alias',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './billing': { types: './dist/billing.d.ts', import: './dist/billing.js' },
            './optional/*.js': {
              types: './dist/optional/*.d.ts',
              import: './dist/optional/*.js',
            },
          },
        },
        extraFiles: {
          'src/billing.ts': `export function setupBilling() { return true }\n`,
        },
        indexSource: `/**
 * Imports a fabricated .js alias that Node ESM rejects.
 *
 * @example
 * \`\`\`ts
 * import { setupBilling } from '@molecule/api-subpath-bad-alias/billing.js'
 * import { missing } from '@molecule/api-subpath-bad-alias/nonexistent.js'
 * import { ghost } from '@molecule/api-subpath-bad-alias/optional/missing.js'
 * console.log(setupBilling, missing, ghost)
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
    ])

    const okRes = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/subpath-strict'],
      baseRef: null,
    })
    expect(okRes.problems).toEqual([])

    const badRes = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/subpath-bad-alias'],
      baseRef: null,
    })
    expect(
      badRes.problems.some((p) =>
        p.includes('unknown self-package subpath "@molecule/api-subpath-bad-alias/billing.js"'),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes('unknown self-package subpath "@molecule/api-subpath-bad-alias/nonexistent.js"'),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'unknown self-package subpath "@molecule/api-subpath-bad-alias/optional/missing.js"',
        ),
      ),
    ).toBe(true)
  })

  it('checks dynamic import(), re-exports, import() types, and require() against package.json exports', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/dynamic-valid',
        name: '@molecule/api-dynamic-valid',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './billing': { types: './dist/billing.d.ts', import: './dist/billing.js' },
          },
        },
        extraFiles: {
          'src/billing.ts': `export function setupBilling() { return true }\nexport type BillingOpts = { key: string }\n`,
        },
        indexSource: `/**
 * Valid dynamic import, re-export, import-type, and require example.
 *
 * @example
 * \`\`\`ts
 * export { setupBilling } from '@molecule/api-dynamic-valid/billing'
 * export async function loadBilling() {
 *   const mod = await import('@molecule/api-dynamic-valid/billing')
 *   const opts: import('@molecule/api-dynamic-valid/billing').BillingOpts = { key: 'k' }
 *   return { mod, opts }
 * }
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/dynamic-invalid',
        name: '@molecule/api-dynamic-invalid',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './billing': { types: './dist/billing.d.ts', import: './dist/billing.js' },
          },
        },
        extraFiles: {
          'src/billing.ts': `export function setupBilling() { return true }\n`,
        },
        indexSource: `/**
 * Invalid dynamic import, re-export, import-type, and require examples.
 *
 * @example
 * \`\`\`ts
 * export * from '@molecule/api-dynamic-invalid/billing.js'
 * export { ghostExport } from '@molecule/api-dynamic-invalid/billing'
 * export async function loadBad() {
 *   const a = await import('@molecule/api-dynamic-invalid/billing.js')
 *   const b = await import(\`@molecule/api-dynamic-invalid/missing\`)
 *   const c = require('@molecule/api-dynamic-invalid/billing.js')
 *   const d: import('@molecule/api-dynamic-invalid/billing.js').Foo = null as never
 *   const e: import('@molecule/api-dynamic-invalid/billing').MissingType = null as never
 *   return { a, b, c, d, e }
 * }
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
    ])

    const okRes = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/dynamic-valid'],
      baseRef: null,
    })
    expect(okRes.problems).toEqual([])

    const badRes = checkPackageDocsQuality({
      rootDir: root,
      targets: ['packages/api/core/dynamic-invalid'],
      baseRef: null,
    })
    expect(
      badRes.problems.some((p) =>
        p.includes(
          're-exports unknown self-package subpath "@molecule/api-dynamic-invalid/billing.js"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          're-exports nonexistent symbol "ghostExport" from "@molecule/api-dynamic-invalid/billing"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'dynamically imports unknown self-package subpath "@molecule/api-dynamic-invalid/billing.js"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'dynamically imports unknown self-package subpath "@molecule/api-dynamic-invalid/missing"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'requires unknown self-package subpath "@molecule/api-dynamic-invalid/billing.js"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'type-imports unknown self-package subpath "@molecule/api-dynamic-invalid/billing.js"',
        ),
      ),
    ).toBe(true)
    expect(
      badRes.problems.some((p) =>
        p.includes(
          'type-imports nonexistent symbol "MissingType" from "@molecule/api-dynamic-invalid/billing"',
        ),
      ),
    ).toBe(true)
  })

  // Initializes temp git repos and spawns multiple --base=ci subprocesses (~2.7s on CI).
  it(
    'fails closed under --base=ci on missing or unresolvable base while permitting explicit initial push',
    { timeout: 20_000 },
    () => {
      const smallSource = `/**
 * Clean package.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const root = makeWorkspace(
        [
          {
            rel: 'packages/api/core/ci-base',
            name: '@molecule/api-ci-base',
            indexSource: smallSource,
          },
        ],
        { sizeAllowlist: {}, emDashAllowlist: {} },
      )
      const git = initGitRepo(root)
      const initialSha = git('rev-parse', 'HEAD').trim()

      // 1. Push CI with missing GITHUB_EVENT_BEFORE MUST fail closed (not silently skip).
      const missingBefore = runGate(root, ['--check', '--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: '',
      })
      expect(missingBefore.status).toBe(1)
      expect(missingBefore.stderr).toContain('push event has no GITHUB_EVENT_BEFORE')

      // 2. Push CI with unresolvable GITHUB_EVENT_BEFORE MUST fail closed.
      const badBefore = runGate(root, ['--check', '--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      })
      expect(badBefore.status).toBe(1)
      expect(badBefore.stderr).toContain('is not an available commit')

      // 3. Pull request CI with missing GITHUB_BASE_REF MUST fail closed.
      const missingPrBase = runGate(root, ['--check', '--base=ci'], {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_BASE_REF: '',
      })
      expect(missingPrBase.status).toBe(1)
      expect(missingPrBase.stderr).toContain('pull_request event has no GITHUB_BASE_REF')

      // 4. Explicit initial branch push (40 zeros) is allowed.
      const initialPush = runGate(root, ['--check', '--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: '0000000000000000000000000000000000000000',
      })
      expect(initialPush.status, initialPush.stderr).toBe(0)

      // 5. Valid push GITHUB_EVENT_BEFORE enforces monotonic shrinking.
      const validPush = runGate(root, ['--check', '--base=ci'], {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: initialSha,
      })
      expect(validPush.status, validPush.stderr).toBe(0)
    },
  )
})
