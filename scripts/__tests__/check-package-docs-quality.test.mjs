import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { afterEach, describe, expect, it } from 'vitest'

import {
  analyzePackageIndex,
  checkPackageDocsQuality,
  collectPackageExportNotes,
  createWorkspaceExportResolver,
  DEFAULT_MAX_AUTHORED_PROSE_BYTES,
  DEFAULT_MAX_BEHAVIOR_BULLET_BYTES,
  DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES,
  DEFAULT_MAX_EXAMPLE_BYTES,
  DEFAULT_MAX_EXAMPLE_CHARS,
  DEFAULT_MAX_EXPORT_NOTE_BYTES,
  DEFAULT_MAX_INTRO_BYTES,
  DEFAULT_MAX_SUMMARY_BYTES,
  DEFAULT_MAX_TOPIC_BYTES,
  discoverAllWorkspacePackages,
  discoverLocalePackages,
  discoverNonLocalePackages,
  extractDefaultBehavioralGuarantees,
  extractExportNotesFromText,
  extractModuleJsDoc,
  splitRemarksTopics,
} from '../check-package-docs-quality.mjs'

const SCRIPT = join(import.meta.dirname, '..', 'check-package-docs-quality.mjs')
const REPO_ROOT = join(import.meta.dirname, '..', '..')
const tempRoots = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function makeWorkspace(packages, { sizeAllowlist, emDashAllowlist, baseline } = {}) {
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
  if (baseline !== undefined) {
    writeFileSync(
      join(root, 'scripts', 'package-docs-baseline.json'),
      JSON.stringify(baseline, null, 2) + '\n',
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

  it('discovers nested packages under another package manifest while ignoring fixtures under src/', () => {
    const root = makeWorkspace([
      {
        rel: 'packages/api/testing',
        name: '@molecule/api-testing',
        indexSource: `/**
 * Parent testing utilities package.
 *
 * @example
 * \`\`\`ts
 * import { createHarness } from '@molecule/api-testing'
 * createHarness()
 * \`\`\`
 *
 * @module
 */
export const createHarness = () => ({})
`,
        extraFiles: {
          'src/fixtures/fake-nested/package.json': JSON.stringify({
            name: '@molecule/fake-fixture-pkg',
            version: '1.0.0',
          }),
          'src/fixtures/fake-nested/src/index.ts': 'export const ignored = true\n',
        },
      },
      {
        rel: 'packages/api/testing/mock-server',
        name: '@molecule/api-mock-server',
        indexSource: `/**
 * Nested mock server package.
 *
 * @example
 * \`\`\`ts
 * import { createMockServer } from '@molecule/api-mock-server'
 * createMockServer()
 * \`\`\`
 *
 * @module
 */
export const createMockServer = () => ({})
`,
      },
    ])

    const nonLocale = discoverNonLocalePackages(root)
    expect(nonLocale.map((p) => p.pkgRel)).toEqual([
      'packages/api/testing',
      'packages/api/testing/mock-server',
    ])

    const resolver = createWorkspaceExportResolver(root)
    expect(resolver.resolveSpecifier('@molecule/api-mock-server')).toContain(
      'packages/api/testing/mock-server/src/index.ts',
    )

    const cleanRes = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
    expect(cleanRes.filesChecked).toBe(2)
    expect(cleanRes.problems).toEqual([])

    // Broken self-import and em-dash inside the nested package both fail closed.
    writeFileSync(
      join(root, 'packages/api/testing/mock-server/src/index.ts'),
      `/**
 * Nested mock server \u2014 disallowed dash.
 *
 * @example
 * \`\`\`ts
 * import { nonexistentExport } from '@molecule/api-mock-server'
 * nonexistentExport()
 * \`\`\`
 *
 * @module
 */
export const createMockServer = () => ({})
`,
    )
    const badRes = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
    expect(
      badRes.problems.some((p) => p.includes('packages/api/testing/mock-server/src/index.ts')),
    ).toBe(true)
    expect(badRes.problems.some((p) => p.includes('em-dash'))).toBe(true)
    expect(badRes.problems.some((p) => p.includes('nonexistent symbol "nonexistentExport"'))).toBe(
      true,
    )
  })

  it('enforces all 5 authored-doc concision limits with exact file:line, block kind, size, and limit', () => {
    const longSummary = 'Detailed module overview prose. '.repeat(28).trim()
    expect(Buffer.byteLength(longSummary, 'utf8')).toBeGreaterThan(DEFAULT_MAX_SUMMARY_BYTES)

    // Multi-byte UTF-8 example: <= 900 chars, yet > 1,024 UTF-8 bytes (each CJK char is 3 bytes).
    const cjkPayload = '\u6f22'.repeat(350)
    const multiByteCode = `const text = '${cjkPayload}'\nconsole.log(text)`
    expect(multiByteCode.length).toBeLessThanOrEqual(DEFAULT_MAX_EXAMPLE_CHARS)
    expect(Buffer.byteLength(multiByteCode, 'utf8')).toBeGreaterThan(DEFAULT_MAX_EXAMPLE_BYTES)

    const longUntitledRemarks = 'Untitled remarks paragraph before any heading. '.repeat(95).trim()
    expect(Buffer.byteLength(longUntitledRemarks, 'utf8')).toBeGreaterThan(DEFAULT_MAX_INTRO_BYTES)

    const longTopicBody = '- Repeated behavioral guarantee bullet item. '.repeat(98).trim()
    expect(Buffer.byteLength(longTopicBody, 'utf8')).toBeGreaterThan(DEFAULT_MAX_TOPIC_BYTES)

    const longExportProse = 'Very long exported declaration usage explanation. '.repeat(13).trim()
    expect(Buffer.byteLength(longExportProse, 'utf8')).toBeGreaterThan(
      DEFAULT_MAX_EXPORT_NOTE_BYTES,
    )

    const longExampleFenceInExport = Array.from(
      { length: 25 },
      (_, i) => `const step${i} = 'example-fence-payload-${i}'`,
    ).join('\n * ')

    const root = makeWorkspace([
      {
        rel: 'packages/api/core/over-summary',
        name: '@molecule/api-over-summary',
        indexSource: `/**
 * ${longSummary}
 *
 * @example
 * \`\`\`ts
 * export const ok = true
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/over-multibyte',
        name: '@molecule/api-over-multibyte',
        indexSource: `/**
 * Compact summary.
 *
 * @example
 * \`\`\`ts
 * ${multiByteCode.split('\n').join('\n * ')}
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/over-intro',
        name: '@molecule/api-over-intro',
        indexSource: `/**
 * Compact summary.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @remarks
 * ${longUntitledRemarks}
 *
 * \`\`\`md
 * ### Heading Inside Fence Must Not Split Topics
 * \`\`\`
 *
 * @module
 */
export const ok = true
`,
      },
      {
        rel: 'packages/api/core/over-export',
        name: '@molecule/api-over-export',
        indexSource: `/**
 * Compact summary.
 *
 * @example
 * \`\`\`ts
 * import { hugeExport, fencedExport } from '@molecule/api-over-export'
 * console.log(hugeExport, fencedExport)
 * \`\`\`
 *
 * @module
 */
export * from './provider.js'
`,
        extraFiles: {
          'src/provider.ts': `/**
 * ${longExportProse}
 */
export function hugeExport(): void {}

/**
 * Concise export prose whose long example fence is excluded from the 512 B budget.
 *
 * @example
 * \`\`\`ts
 * ${longExampleFenceInExport}
 * \`\`\`
 */
export function fencedExport(): void {}
`,
        },
      },
      {
        rel: 'packages/api/core/over-topic',
        name: '@molecule/api-over-topic',
        indexSource: `/**
 * Compact summary.
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * ${longTopicBody}
 *
 * @module
 */
export const ok = true
`,
      },
    ])

    const res = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
    expect(res.filesChecked).toBe(5)

    // 1. Summary limit
    expect(
      res.problems.some((p) =>
        /packages\/api\/core\/over-summary\/src\/index\.ts:\d+: module summary is \d+ UTF-8 bytes \(limit 768 UTF-8 bytes\)/.test(
          p,
        ),
      ),
    ).toBe(true)

    // 2. Multi-byte first @example byte limit (> 1,024 B while <= 900 chars)
    expect(
      res.problems.some((p) =>
        /packages\/api\/core\/over-multibyte\/src\/index\.ts:\d+: first @example is \d+ UTF-8 bytes \(limit 1024 UTF-8 bytes\)/.test(
          p,
        ),
      ),
    ).toBe(true)
    expect(res.problems.some((p) => p.includes('over-multibyte') && p.includes('chars'))).toBe(
      false,
    )

    // 3. Default module intro limit (and ### inside code fence did not split into a topic)
    expect(
      res.problems.some((p) =>
        /packages\/api\/core\/over-intro\/src\/index\.ts:\d+: default module intro .* is \d+ UTF-8 bytes \(limit 4096 UTF-8 bytes\)/.test(
          p,
        ),
      ),
    ).toBe(true)
    const introDoc = extractModuleJsDoc(
      readFileSync(join(root, 'packages/api/core/over-intro/src/index.ts'), 'utf8'),
    )
    expect(splitRemarksTopics(introDoc.remarks).topics).toEqual([])

    // 4. Export note limit catches re-exported hugeExport in provider.ts, excludes @example fence on fencedExport
    expect(
      res.problems.some((p) =>
        /packages\/api\/core\/over-export\/src\/provider\.ts:\d+: export note for "hugeExport" is \d+ UTF-8 bytes \(limit 512 UTF-8 bytes\)/.test(
          p,
        ),
      ),
    ).toBe(true)
    expect(res.problems.some((p) => p.includes('fencedExport'))).toBe(false)

    // 5. Named ### Topic limit
    expect(
      res.problems.some((p) =>
        /packages\/api\/core\/over-topic\/src\/index\.ts:\d+: @remarks topic "### Behavioral Guarantees" is \d+ UTF-8 bytes \(limit 4096 UTF-8 bytes\)/.test(
          p,
        ),
      ),
    ).toBe(true)
  })

  // Initializes temp git repo and spawns multiple CLI checks for the baseline ratchet.
  it(
    'enforces strictly shrink-only package-docs-baseline.json ratchet (grow/new/bloat fail, shrink passes)',
    { timeout: 20_000 },
    () => {
      const longSummary = 'Oversized module summary text for migration baseline test. '
        .repeat(16)
        .trim()
      const longSummaryBigger = `${longSummary} Extra sentence that grows summary.`
      const longTopic = '- Oversized topic entry line for migration baseline test. '
        .repeat(80)
        .trim()
      const longTopicBigger = `${longTopic}\n * - Extra bullet that grows topic.`

      const makeSource = (summary, topic) => `/**
 * ${summary}
 *
 * @example
 * \`\`\`ts
 * const ok = true
 * console.log(ok)
 * \`\`\`
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * ${topic}
 *
 * @module
 */
export const ok = true
`
      const cleanSource = `/**
 * Compact summary.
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

      const initialSource = makeSource(longSummary, longTopic)
      const initialAnalysis = analyzePackageIndex(initialSource, {
        pkgRel: 'packages/api/core/legacy',
      })
      const initialBaseline = {
        'packages/api/core/legacy': initialAnalysis.computedBaselineEntry,
      }
      expect(initialBaseline['packages/api/core/legacy'].summaryBytes).toBeGreaterThan(
        DEFAULT_MAX_SUMMARY_BYTES,
      )
      expect(
        initialBaseline['packages/api/core/legacy'].topics['Behavioral Guarantees'],
      ).toBeGreaterThan(DEFAULT_MAX_TOPIC_BYTES)

      const root = makeWorkspace(
        [
          {
            rel: 'packages/api/core/legacy',
            name: '@molecule/api-legacy',
            indexSource: initialSource,
          },
          { rel: 'packages/api/core/clean', name: '@molecule/api-clean', indexSource: cleanSource },
        ],
        { sizeAllowlist: {}, emDashAllowlist: {}, baseline: initialBaseline },
      )
      initGitRepo(root)

      // 0. Passes at initial baseline.
      expect(runGate(root, ['--check', '--base=HEAD', '--registry=none']).status).toBe(0)

      // 1. Growing a baselined metric cap fails vs HEAD.
      const grownSource = makeSource(longSummaryBigger, longTopicBigger)
      const grownAnalysis = analyzePackageIndex(grownSource, {
        pkgRel: 'packages/api/core/legacy',
      })
      writeFileSync(join(root, 'packages/api/core/legacy/src/index.ts'), grownSource)
      writeFileSync(
        join(root, 'scripts/package-docs-baseline.json'),
        JSON.stringify(
          { 'packages/api/core/legacy': grownAnalysis.computedBaselineEntry },
          null,
          2,
        ) + '\n',
      )
      const grewRes = runGate(root, ['--check', '--base=HEAD', '--registry=none'])
      expect(grewRes.status).toBe(1)
      expect(grewRes.stderr).toContain('package-docs-baseline.json: baseline growth vs HEAD')
      expect(grewRes.stderr).toContain('summaryBytes cap increased')
      expect(grewRes.stderr).toContain('topics["Behavioral Guarantees"] cap increased')

      // 2. Adding a new package key to package-docs-baseline.json fails vs HEAD.
      writeFileSync(join(root, 'packages/api/core/legacy/src/index.ts'), initialSource)
      writeFileSync(join(root, 'packages/api/core/clean/src/index.ts'), initialSource)
      writeFileSync(
        join(root, 'scripts/package-docs-baseline.json'),
        JSON.stringify(
          {
            'packages/api/core/legacy': initialAnalysis.computedBaselineEntry,
            'packages/api/core/clean': initialAnalysis.computedBaselineEntry,
          },
          null,
          2,
        ) + '\n',
      )
      const newKeyRes = runGate(root, ['--check', '--base=HEAD', '--registry=none'])
      expect(newKeyRes.status).toBe(1)
      expect(newKeyRes.stderr).toContain('baseline growth vs HEAD: added "packages/api/core/clean"')

      // 3. Bloat fails when package is remediated but still listed in package-docs-baseline.json.
      writeFileSync(join(root, 'packages/api/core/legacy/src/index.ts'), cleanSource)
      writeFileSync(join(root, 'packages/api/core/clean/src/index.ts'), cleanSource)
      writeFileSync(
        join(root, 'scripts/package-docs-baseline.json'),
        JSON.stringify(initialBaseline, null, 2) + '\n',
      )
      const bloatRes = runGate(root, ['--check', '--base=HEAD', '--registry=none'])
      expect(bloatRes.status).toBe(1)
      expect(bloatRes.stderr).toContain('baseline bloat')

      // 4. Shrinking/removing remediated entries passes vs HEAD.
      writeFileSync(join(root, 'scripts/package-docs-baseline.json'), '{}\n')
      const shrunkRes = runGate(root, ['--check', '--base=HEAD', '--registry=none'])
      expect(shrunkRes.status, shrunkRes.stderr).toBe(0)
    },
  )

  it('checks locale packages, subpath @module JSDocs, and registry.json reconciliation', () => {
    const longSubpathSummary = 'Subpath module summary exceeding byte limit. '.repeat(20).trim()
    const root = makeWorkspace([
      {
        rel: 'packages/api/core/multi',
        name: '@molecule/api-multi',
        manifest: {
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './dist': { types: './dist/index.d.ts', import: './dist/index.js' },
            './express': { types: './dist/express.d.ts', import: './dist/express.js' },
            './plain': { types: './dist/plain.d.ts', import: './dist/plain.js' },
          },
        },
        indexSource: `/**
 * Root entry point.
 *
 * @example
 * \`\`\`ts
 * import { createCore } from '@molecule/api-multi'
 * createCore()
 * \`\`\`
 *
 * @module
 */
export const createCore = () => ({})
`,
        extraFiles: {
          'src/express.ts': `/**
 * ${longSubpathSummary}
 *
 * @module
 */
export const createRouter = () => ({})
`,
          'src/plain.ts': `// Plain helper without @module JSDoc (ignored for subpath module checks)\nexport const plain = 1\n`,
        },
      },
      {
        rel: 'packages/app/locales/clean-locale',
        name: '@molecule/app-locales-clean-locale',
        indexSource: `/**
 * Clean locale translations without needing an example.
 *
 * @module
 */
export const en = { ok: 'OK' }
`,
      },
      {
        rel: 'packages/app/locales/bad-locale',
        name: '@molecule/app-locales-bad-locale',
        indexSource: `/**
 * Locale module \u2014 disallowed em-dash.
 *
 * @module
 */
export const en = { ok: 'OK' }
`,
      },
      {
        rel: 'packages/app/frameworks/private-tool',
        name: '@molecule/app-private-tool',
        manifest: { private: true },
        indexSource: null,
      },
    ])

    expect(discoverLocalePackages(root).map((p) => p.pkgRel)).toEqual([
      'packages/app/locales/bad-locale',
      'packages/app/locales/clean-locale',
    ])
    expect(discoverAllWorkspacePackages(root)).toHaveLength(4)

    const checkRes = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
    expect(checkRes.filesChecked).toBe(1)
    expect(checkRes.localePackagesChecked).toBe(2)
    expect(checkRes.subpathsChecked).toBe(2)
    expect(
      checkRes.problems.some(
        (p) => p.includes('packages/api/core/multi/src/express.ts') && p.includes('module summary'),
      ),
    ).toBe(true)
    expect(
      checkRes.problems.some(
        (p) => p.includes('packages/app/locales/bad-locale/src/index.ts') && p.includes('em-dash'),
      ),
    ).toBe(true)
    expect(checkRes.problems.some((p) => p.includes('clean-locale'))).toBe(false)
    expect(checkRes.problems.some((p) => p.includes('plain.ts'))).toBe(false)

    // Fix bad-locale and express.ts, then verify registry reconciliation (packages + pendingPackages).
    writeFileSync(
      join(root, 'packages/app/locales/bad-locale/src/index.ts'),
      `export const en = { ok: 'OK' }\n`,
    )
    writeFileSync(
      join(root, 'packages/api/core/multi/src/express.ts'),
      `/**\n * Compact Express subpath.\n *\n * @module\n */\nexport const createRouter = () => ({})\n`,
    )
    const regPath = join(root, 'registry.json')
    writeFileSync(
      regPath,
      JSON.stringify(
        {
          packages: {
            '@molecule/api-multi': { path: 'packages/api/core/multi' },
            '@molecule/app-locales-clean-locale': { path: 'packages/app/locales/clean-locale' },
          },
          pendingPackages: {
            '@molecule/app-locales-bad-locale': { path: 'packages/app/locales/bad-locale' },
          },
        },
        null,
        2,
      ) + '\n',
    )

    const reconciled = checkPackageDocsQuality({
      rootDir: root,
      baseRef: null,
      registryPath: regPath,
    })
    expect(reconciled.registryReconciled).toBe(true)
    expect(reconciled.problems).toEqual([])

    // Stale registry entry fails reconciliation.
    writeFileSync(
      regPath,
      JSON.stringify(
        {
          packages: {
            '@molecule/api-multi': { path: 'packages/api/core/multi' },
            '@molecule/app-locales-clean-locale': { path: 'packages/app/locales/clean-locale' },
            '@molecule/api-ghost': { path: 'packages/api/core/ghost' },
          },
          pendingPackages: {
            '@molecule/app-locales-bad-locale': { path: 'packages/app/locales/bad-locale' },
          },
        },
        null,
        2,
      ) + '\n',
    )
    const driftRes = checkPackageDocsQuality({
      rootDir: root,
      baseRef: null,
      registryPath: regPath,
    })
    expect(
      driftRes.problems.some(
        (p) => p.includes('registry reconciliation') && p.includes('@molecule/api-ghost'),
      ),
    ).toBe(true)

    // Missing explicit --registry fails closed.
    const missingRegCli = runGate(root, ['--check', '--registry', join(root, 'missing.json')])
    expect(missingRegCli.status).toBe(1)
    expect(missingRegCli.stderr).toContain('--registry: file not found')
  })

  it('verifies real repo packages: mock-server, comment, and app/core/ui provider + types', () => {
    // 1. Nested mock-server discovery + zero em-dashes + clean module budgets.
    const discovered = discoverNonLocalePackages(REPO_ROOT)
    expect(discovered.some((p) => p.pkgRel === 'packages/api/testing/mock-server')).toBe(true)

    const mockServerIndex = readFileSync(
      join(REPO_ROOT, 'packages/api/testing/mock-server/src/index.ts'),
      'utf8',
    )
    expect(mockServerIndex).not.toContain('\u2014')
    const mockServerRes = checkPackageDocsQuality({
      rootDir: REPO_ROOT,
      targets: ['packages/api/testing/mock-server'],
      baseRef: null,
      registryPath: null,
    })
    expect(mockServerRes.problems).toEqual([])

    // 2. Comment resource: compact, deduplicated, zero em-dashes, status precedence first, all module budgets met.
    const commentIndex = readFileSync(
      join(REPO_ROOT, 'packages/api/resources/comment/src/index.ts'),
      'utf8',
    )
    expect(commentIndex).not.toContain('\u2014')
    const commentAnalysis = analyzePackageIndex(commentIndex, {
      pkgRel: 'packages/api/resources/comment',
      pkgName: '@molecule/api-resource-comment',
    })
    expect(commentAnalysis.summaryBytes).toBeLessThanOrEqual(DEFAULT_MAX_SUMMARY_BYTES)
    expect(commentAnalysis.firstExampleChars).toBeLessThanOrEqual(DEFAULT_MAX_EXAMPLE_CHARS)
    expect(commentAnalysis.firstExampleBytes).toBeLessThanOrEqual(DEFAULT_MAX_EXAMPLE_BYTES)
    expect(commentAnalysis.introBytes).toBeLessThanOrEqual(DEFAULT_MAX_INTRO_BYTES)
    expect(commentAnalysis.topics).toEqual({})
    const commentDoc = extractModuleJsDoc(
      commentIndex,
      'packages/api/resources/comment/src/index.ts',
    )
    const behavioralTopic = splitRemarksTopics(commentDoc.remarks).topics.find(
      (t) => t.name === 'Behavioral Guarantees',
    )
    expect(behavioralTopic).toBeDefined()
    expect(behavioralTopic.text).toMatch(
      /^### Behavioral Guarantees\n+- \*\*HTTP status precedence/,
    )
    expect(behavioralTopic.text).toContain('POST /:resourceType/:resourceId/comments')
    expect(behavioralTopic.text).toContain('allowedResourceTypes')
    expect(behavioralTopic.text).toContain('checked BEFORE access policy')
    expect(behavioralTopic.text).toContain('GET /:resourceType/:resourceId/comments')
    expect(behavioralTopic.text).toContain('/comments/:commentId')
    expect(behavioralTopic.bytes).toBeLessThanOrEqual(DEFAULT_MAX_TOPIC_BYTES)

    const commentRes = checkPackageDocsQuality({
      rootDir: REPO_ROOT,
      targets: ['packages/api/resources/comment'],
      baseRef: null,
      registryPath: null,
    })
    expect(commentRes.problems).toEqual([])

    // 3. app/core/ui provider.ts and types.ts: zero em-dashes, explicit pointers, export notes <= 512 B.
    const uiProvider = readFileSync(join(REPO_ROOT, 'packages/app/core/ui/src/provider.ts'), 'utf8')
    const uiTypes = readFileSync(join(REPO_ROOT, 'packages/app/core/ui/src/types.ts'), 'utf8')
    expect(uiProvider).not.toContain('\u2014')
    expect(uiTypes).not.toContain('\u2014')

    for (const [label, source] of [
      ['provider.ts', uiProvider],
      ['types.ts', uiTypes],
    ]) {
      expect(source, `${label} pointers`).toContain('@see UIClassMapPrimitives')
      expect(source, `${label} pointers`).toContain('@see DisplayBox')
      expect(source, `${label} pointers`).toContain('@see StyleCondition')
      expect(source, `${label} pointers`).toContain("cm.display('hidden')")
      expect(source, `${label} pointers`).toContain('cm.hiddenBelow(bp)')
      expect(source, `${label} pointers`).toContain('cm.hiddenFrom(bp)')
      expect(source, `${label} pointers`).toContain('cm.when(condition)')
    }

    const providerNotes = extractExportNotesFromText(
      uiProvider,
      'packages/app/core/ui/src/provider.ts',
    )
    const getClassMapNote = providerNotes.find((n) => n.name === 'getClassMap')
    expect(getClassMapNote).toBeDefined()
    expect(getClassMapNote.bytes).toBeLessThanOrEqual(DEFAULT_MAX_EXPORT_NOTE_BYTES)

    const uiAllNotes = collectPackageExportNotes(
      join(REPO_ROOT, 'packages/app/core/ui/src/index.ts'),
      REPO_ROOT,
      join(REPO_ROOT, 'packages/app/core/ui'),
    )
    const uiClassMapNote = uiAllNotes.find((n) => n.name === 'UIClassMap')
    expect(uiClassMapNote).toBeDefined()
    expect(uiClassMapNote.bytes).toBeLessThanOrEqual(DEFAULT_MAX_EXPORT_NOTE_BYTES)

    // 4. Comment ./express subpath carries behavioral guarantees (400 vs 404) with zero em-dashes.
    const commentRouter = readFileSync(
      join(REPO_ROOT, 'packages/api/resources/comment/src/router.ts'),
      'utf8',
    )
    expect(commentRouter).not.toContain('\u2014')
    const routerDoc = extractModuleJsDoc(
      commentRouter,
      'packages/api/resources/comment/src/router.ts',
    )
    expect(routerDoc).not.toBeNull()
    const routerBehavioral = splitRemarksTopics(routerDoc.remarks).topics.find(
      (t) => t.name === 'Behavioral Guarantees',
    )
    expect(routerBehavioral).toBeDefined()
    expect(routerBehavioral.text).toContain('400')
    expect(routerBehavioral.text).toContain('404')
    expect(routerBehavioral.text).toContain('allowedResourceTypes')
    expect(routerBehavioral.text).toContain('checked BEFORE access policy')

    // 5. mock-server ./browser subpath has zero em-dashes.
    const mockServerBrowser = readFileSync(
      join(REPO_ROOT, 'packages/api/testing/mock-server/src/browser/index.ts'),
      'utf8',
    )
    expect(mockServerBrowser).not.toContain('\u2014')
  })

  it('tracks per-export exportNotes baselines so a new 600 B export cannot hide behind an 800 B legacy export, and checks subpaths without @module JSDoc', () => {
    const legacyNote800 = 'Legacy exported function usage guidance prose for baseline test. '
      .repeat(13)
      .trim()
    const newNote600 = 'Newly added exported function usage guidance prose exceeding limit. '
      .repeat(10)
      .trim()
    expect(Buffer.byteLength(legacyNote800, 'utf8')).toBeGreaterThan(750)
    expect(Buffer.byteLength(newNote600, 'utf8')).toBeGreaterThan(550)
    expect(Buffer.byteLength(newNote600, 'utf8')).toBeLessThan(
      Buffer.byteLength(legacyNote800, 'utf8'),
    )

    const root = makeWorkspace(
      [
        {
          rel: 'packages/api/core/per-export',
          name: '@molecule/api-per-export',
          manifest: {
            exports: {
              '.': { types: './dist/index.d.ts', import: './dist/index.js' },
              './plain': { types: './dist/plain.d.ts', import: './dist/plain.js' },
            },
          },
          indexSource: `/**
 * Package verifying per-export baselines and plain subpaths.
 *
 * @example
 * \`\`\`ts
 * import { legacyFn } from '@molecule/api-per-export'
 * legacyFn()
 * \`\`\`
 *
 * @module
 */

/**
 * ${legacyNote800}
 */
export function legacyFn(): void {}

/**
 * ${newNote600}
 */
export function newFn(): void {}
`,
          extraFiles: {
            'src/plain.ts': `// Subpath intentionally without a top-level @module JSDoc block.
/**
 * ${newNote600}
 */
export function plainSubpathOversized(): void {}
`,
          },
        },
      ],
      {
        sizeAllowlist: {},
        emDashAllowlist: {},
        baseline: {
          'packages/api/core/per-export': {
            exportNotes: {
              legacyFn: Buffer.byteLength(legacyNote800, 'utf8'),
            },
          },
        },
      },
    )

    const res = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
    // legacyFn is baselined at ~800 B so it passes; newFn (~600 B) MUST fail instead of hiding behind legacyFn.
    expect(res.problems.some((p) => p.includes('export note for "legacyFn"'))).toBe(false)
    expect(
      res.problems.some(
        (p) =>
          p.includes('packages/api/core/per-export/src/index.ts') &&
          p.includes('export note for "newFn"') &&
          p.includes('limit 512 UTF-8 bytes'),
      ),
    ).toBe(true)
    // Subpath without @module JSDoc MUST still fail for its oversized export note.
    expect(
      res.problems.some(
        (p) =>
          p.includes('packages/api/core/per-export/src/plain.ts') &&
          p.includes('export note for "plainSubpathOversized"') &&
          p.includes('limit 512 UTF-8 bytes'),
      ),
    ).toBe(true)
  })

  it(
    'enforces aggregate behavioral guarantees (1536 B), default authored prose (3072 B), and individual behavior bullet (384 B) with shrink-only monotonicity',
    { timeout: 20_000 },
    () => {
      const bullet300 = `**Contract item:** ${'Verifies deterministic behavior across retries. '.repeat(6).trim()}`
      expect(Buffer.byteLength(bullet300, 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MAX_BEHAVIOR_BULLET_BYTES,
      )
      const bullet430 = `**Oversized bullet:** ${'Explains excessive runtime detail inline instead of a topic. '.repeat(7).trim()}`
      expect(Buffer.byteLength(bullet430, 'utf8')).toBeGreaterThan(
        DEFAULT_MAX_BEHAVIOR_BULLET_BYTES,
      )

      // 6 bullets * ~300 B = ~1800 B (> 1536 B), each <= 384 B.
      const combinedOver = Array.from({ length: 6 }, (_, i) => `- ${i + 1}. ${bullet300}`).join(
        '\n * ',
      )

      // Topic prose > 2500 B under an opt-in heading MUST NOT count toward defaultAuthoredProseBytes.
      const optInTopic = 'Extended reference table row documentation. '.repeat(60).trim()

      const cleanWithOptIn = `/**
 * Concise summary.
 *
 * @example
 * \`\`\`ts
 * export const ok = true
 * \`\`\`
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Compact guarantee:** Keeps defaults small and explicit.
 *
 * ### Reference Details
 *
 * ${optInTopic}
 *
 * @module
 */
export const ok = true
`
      const cleanAnalysis = analyzePackageIndex(cleanWithOptIn, {
        pkgRel: 'packages/api/core/clean-opt-in',
      })
      expect(cleanAnalysis.problems).toEqual([])
      expect(cleanAnalysis.behavioralGuaranteesBytes).toBeLessThanOrEqual(
        DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES,
      )
      expect(cleanAnalysis.defaultAuthoredProseBytes).toBeLessThanOrEqual(
        DEFAULT_MAX_AUTHORED_PROSE_BYTES,
      )
      expect(cleanAnalysis.maxBehaviorBulletBytes).toBeLessThanOrEqual(
        DEFAULT_MAX_BEHAVIOR_BULLET_BYTES,
      )

      // Key Contracts in module description must NOT be double-counted in defaultAuthoredProseBytes.
      const keyContractsInDesc = `/**
 * Concise intro.
 *
 * ### Key Contracts
 *
 * - **Alpha:** Keeps output deterministic.
 *
 * @example
 * \`\`\`ts
 * export const ok = true
 * \`\`\`
 *
 * @module
 */
export const ok = true
`
      const keyContractsDoc = extractModuleJsDoc(keyContractsInDesc)
      const keyContractsGuarantees = extractDefaultBehavioralGuarantees(keyContractsDoc)
      expect(keyContractsGuarantees.bullets).toHaveLength(1)
      const keyContractsAnalysis = analyzePackageIndex(keyContractsInDesc, {
        pkgRel: 'packages/api/core/key-contracts-desc',
      })
      expect(keyContractsAnalysis.defaultAuthoredProseBytes).toBe(keyContractsAnalysis.introBytes)

      const overGuaranteesSource = `/**
 * Summary prose staying under 768 bytes.
 *
 * @example
 * \`\`\`ts
 * export const ok = true
 * \`\`\`
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * ${combinedOver}
 *
 * @module
 */
export const ok = true
`
      const overBulletSource = `/**
 * Summary prose staying under 768 bytes.
 *
 * @example
 * \`\`\`ts
 * export const ok = true
 * \`\`\`
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - ${bullet430}
 *
 * @module
 */
export const ok = true
`
      const overAggregateProseSource = `/**
 * ${'Moderate summary sentence for aggregate check. '.repeat(14).trim()}
 *
 * @example
 * \`\`\`ts
 * ${Array.from({ length: 16 }, (_, i) => `const item${i} = 'example-value-${i}-padding'`).join('\n * ')}
 * \`\`\`
 *
 * @remarks
 * ${'Untitled remarks detail that stays below 4096 intro cap yet pushes aggregate over 3072. '.repeat(14).trim()}
 *
 * ### Behavioral Guarantees
 *
 * - **One:** ${'Clear guarantee line. '.repeat(10).trim()}
 * - **Two:** ${'Clear guarantee line. '.repeat(10).trim()}
 * - **Three:** ${'Clear guarantee line. '.repeat(10).trim()}
 *
 * @module
 */
export const ok = true
`

      const root = makeWorkspace([
        {
          rel: 'packages/api/core/over-guar',
          name: '@molecule/api-over-guar',
          indexSource: overGuaranteesSource,
        },
        {
          rel: 'packages/api/core/over-bullet',
          name: '@molecule/api-over-bullet',
          indexSource: overBulletSource,
        },
        {
          rel: 'packages/api/core/over-prose',
          name: '@molecule/api-over-prose',
          indexSource: overAggregateProseSource,
        },
      ])

      const failRes = checkPackageDocsQuality({ rootDir: root, baseRef: null, registryPath: null })
      expect(
        failRes.problems.some((p) =>
          /over-guar\/src\/index\.ts:\d+: default behavioral guarantees combined is \d+ UTF-8 bytes \(limit 1536 UTF-8 bytes\)/.test(
            p,
          ),
        ),
      ).toBe(true)
      expect(
        failRes.problems.some((p) =>
          /over-bullet\/src\/index\.ts:\d+: default behavior bullet is \d+ UTF-8 bytes \(limit 384 UTF-8 bytes\)/.test(
            p,
          ),
        ),
      ).toBe(true)
      expect(
        failRes.problems.some((p) =>
          /over-prose\/src\/index\.ts:\d+: aggregate default authored prose \(including first @example\) is \d+ UTF-8 bytes \(limit 3072 UTF-8 bytes\)/.test(
            p,
          ),
        ),
      ).toBe(true)

      // Shrink-only monotonicity for the 3 new metrics against git HEAD.
      const monoRoot = makeWorkspace(
        [
          {
            rel: 'packages/api/core/legacy-agg',
            name: '@molecule/api-legacy-agg',
            indexSource: overGuaranteesSource,
          },
          {
            rel: 'packages/api/core/clean-agg',
            name: '@molecule/api-clean-agg',
            indexSource: cleanWithOptIn,
          },
        ],
        {
          sizeAllowlist: {},
          emDashAllowlist: {},
          baseline: {
            'packages/api/core/legacy-agg': analyzePackageIndex(overGuaranteesSource, {
              pkgRel: 'packages/api/core/legacy-agg',
            }).computedBaselineEntry,
          },
        },
      )
      initGitRepo(monoRoot)
      expect(runGate(monoRoot, ['--check', '--base=HEAD', '--registry=none']).status).toBe(0)

      // Growing behavioralGuaranteesBytes fails vs HEAD.
      const grownGuar = overGuaranteesSource.replace(
        '@module',
        '* - **Extra:** Additional bullet growing combined guarantees.\n *\n * @module',
      )
      writeFileSync(join(monoRoot, 'packages/api/core/legacy-agg/src/index.ts'), grownGuar)
      writeFileSync(
        join(monoRoot, 'scripts/package-docs-baseline.json'),
        JSON.stringify(
          {
            'packages/api/core/legacy-agg': analyzePackageIndex(grownGuar, {
              pkgRel: 'packages/api/core/legacy-agg',
            }).computedBaselineEntry,
          },
          null,
          2,
        ) + '\n',
      )
      const grewAggRes = runGate(monoRoot, ['--check', '--base=HEAD', '--registry=none'])
      expect(grewAggRes.status).toBe(1)
      expect(grewAggRes.stderr).toContain('behavioralGuaranteesBytes cap increased')

      // Adding a brand-new baselined key with aggregate metrics fails vs HEAD.
      writeFileSync(
        join(monoRoot, 'packages/api/core/legacy-agg/src/index.ts'),
        overGuaranteesSource,
      )
      writeFileSync(join(monoRoot, 'packages/api/core/clean-agg/src/index.ts'), overBulletSource)
      writeFileSync(
        join(monoRoot, 'scripts/package-docs-baseline.json'),
        JSON.stringify(
          {
            'packages/api/core/legacy-agg': analyzePackageIndex(overGuaranteesSource, {
              pkgRel: 'packages/api/core/legacy-agg',
            }).computedBaselineEntry,
            'packages/api/core/clean-agg': analyzePackageIndex(overBulletSource, {
              pkgRel: 'packages/api/core/clean-agg',
            }).computedBaselineEntry,
          },
          null,
          2,
        ) + '\n',
      )
      const newAggKeyRes = runGate(monoRoot, ['--check', '--base=HEAD', '--registry=none'])
      expect(newAggKeyRes.status).toBe(1)
      expect(newAggKeyRes.stderr).toContain(
        'baseline growth vs HEAD: added "packages/api/core/clean-agg"',
      )
    },
  )

  it('verifies W38-05 remediated packages have zero baseline exceptions and pass all concision limits', () => {
    const baseline = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/package-docs-baseline.json'), 'utf8'),
    )
    const clearedKeys = [
      'packages/api/utilities/static-site',
      'packages/api/utilities/static-site#./annotated',
      'packages/api/utilities/static-site#./dev',
      'packages/api/utilities/static-site#./testing',
      'packages/api/bonds/ai-summarization/llm',
      'packages/api/core/text-provenance',
    ]
    for (const key of clearedKeys) {
      expect(Object.hasOwn(baseline, key), `${key} should be cleared from baseline`).toBe(false)
    }

    const res = checkPackageDocsQuality({
      rootDir: REPO_ROOT,
      targets: [
        'packages/api/utilities/static-site',
        'packages/api/bonds/ai-summarization/llm',
        'packages/api/core/text-provenance',
        'packages/api/resources/article',
        'packages/app/frameworks/react-ui',
      ],
      baseRef: null,
      registryPath: null,
    })
    expect(res.problems).toEqual([])

    // Verify tap -> follow contradiction fix in static-site root docs.
    const staticIndex = readFileSync(
      join(REPO_ROOT, 'packages/api/utilities/static-site/src/index.ts'),
      'utf8',
    )
    expect(staticIndex).toContain('kinds `summary` (`follow`) + `provenance` (`follow`)')
    expect(staticIndex).not.toContain('`provenance` (`tap`)')

    // Verify consolidated W38-12 article registration contract appears once.
    const articleIndex = readFileSync(
      join(REPO_ROOT, 'packages/api/resources/article/src/index.ts'),
      'utf8',
    )
    expect(articleIndex).toContain(
      '`createArticleRouter()` and `createArticleHandlers()` register article access, slug-to-UUID resolution and the plural alias by default; standalone service users call `registerArticleResourceAccess()`.',
    )
    expect(articleIndex.match(/slug-to-UUID resolv|slug-to-UUID resolution/g)?.length ?? 0).toBe(1)
  })
})
