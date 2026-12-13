/**
 * Tests for the pre-publish workspace overlay loader used by native backend parity tests.
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import {
  compareSemver,
  parseSemver,
  scanPendingChangesetPackages,
} from '../lib/workspace-reference-loader.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const LOADER_PATH = join(REPO_ROOT, 'scripts', 'lib', 'workspace-reference-loader.mjs')
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Create a self-contained mini molecule workspace with a `<lang>/reference/node_modules`
 * install so child `node` processes exercise the real `--import` hook path.
 */
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ws-ref-loader-'))
  dirs.push(dir)

  // Copy the loader into the fixture repo so its `ROOT` points at `dir`.
  mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
  const loaderSource = join(dir, 'scripts', 'lib', 'workspace-reference-loader.mjs')
  execFileSync('cp', [LOADER_PATH, loaderSource])

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'fixture-molecule',
      private: true,
      type: 'module',
      workspaces: ['packages/api/core/*', 'packages/api/resources/*'],
    }),
  )

  // 1. Unchanged package: @molecule/api-bond@1.0.0 (workspace === npm reference).
  const bondSrc = join(dir, 'packages/api/core/bond/src')
  mkdirSync(bondSrc, { recursive: true })
  writeFileSync(
    join(dir, 'packages/api/core/bond/package.json'),
    JSON.stringify({ name: '@molecule/api-bond', version: '1.0.0', type: 'module' }),
  )
  writeFileSync(
    join(bondSrc, 'index.ts'),
    `export const SOURCE = 'workspace-bond'\nexport const state: string[] = []\nexport const bond = (v: string) => state.push(v)\nexport const getAll = () => [...state]\n`,
  )

  const bondRef = join(dir, 'lang/reference/node_modules/@molecule/api-bond')
  mkdirSync(join(bondRef, 'dist'), { recursive: true })
  writeFileSync(
    join(bondRef, 'package.json'),
    JSON.stringify({
      name: '@molecule/api-bond',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './dist/index.js' },
    }),
  )
  writeFileSync(
    join(bondRef, 'dist/index.js'),
    `export const SOURCE = 'npm-bond'\nexport const state = []\nexport const bond = (v) => state.push(v)\nexport const getAll = () => [...state]\n`,
  )

  // 2. Bumped package: @molecule/api-resource-ai-models (workspace 1.27.0 > npm 1.26.0).
  const aiSrc = join(dir, 'packages/api/resources/ai-models/src')
  mkdirSync(aiSrc, { recursive: true })
  writeFileSync(
    join(dir, 'packages/api/resources/ai-models/package.json'),
    JSON.stringify({
      name: '@molecule/api-resource-ai-models',
      version: '1.27.0',
      type: 'module',
      exports: { '.': './dist/index.js' },
    }),
  )
  writeFileSync(
    join(aiSrc, 'models.ts'),
    `export type Model = { id: string }\nexport const MODELS: Model[] = [{ id: 'gpt-6.3-astra-healthcare' }]\n`,
  )
  writeFileSync(
    join(aiSrc, 'index.ts'),
    `import { getAll } from '@molecule/api-bond'\nexport { MODELS } from './models.js'\nexport const readBonded = (): string[] => getAll()\n`,
  )

  const aiRef = join(dir, 'lang/reference/node_modules/@molecule/api-resource-ai-models')
  mkdirSync(join(aiRef, 'dist'), { recursive: true })
  writeFileSync(
    join(aiRef, 'package.json'),
    JSON.stringify({
      name: '@molecule/api-resource-ai-models',
      version: '1.26.0',
      type: 'module',
      exports: { '.': './dist/index.js' },
    }),
  )
  writeFileSync(
    join(aiRef, 'dist/index.js'),
    `import { getAll } from '@molecule/api-bond'\nexport const MODELS = [{ id: 'old-model' }]\nexport const readBonded = () => getAll()\n`,
  )

  // 3. Changeset-only package: @molecule/api-resource-notes (workspace 1.0.0 === npm 1.0.0,
  //    but has an unconsumed .changeset entry).
  const notesSrc = join(dir, 'packages/api/resources/notes/src')
  mkdirSync(notesSrc, { recursive: true })
  writeFileSync(
    join(dir, 'packages/api/resources/notes/package.json'),
    JSON.stringify({ name: '@molecule/api-resource-notes', version: '1.0.0', type: 'module' }),
  )
  writeFileSync(join(notesSrc, 'index.ts'), `export const ORIGIN: string = 'workspace-changeset'\n`)

  const notesRef = join(dir, 'lang/reference/node_modules/@molecule/api-resource-notes')
  mkdirSync(join(notesRef, 'dist'), { recursive: true })
  writeFileSync(
    join(notesRef, 'package.json'),
    JSON.stringify({
      name: '@molecule/api-resource-notes',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './dist/index.js' },
    }),
  )
  writeFileSync(join(notesRef, 'dist/index.js'), `export const ORIGIN = 'npm-notes'\n`)

  mkdirSync(join(dir, '.changeset'), { recursive: true })
  writeFileSync(
    join(dir, '.changeset/notes-update.md'),
    `---\n'@molecule/api-resource-notes': patch\n---\n\nUpdate notes contract.\n`,
  )

  // 4. Workspace package NOT installed in reference/node_modules (must still fail resolution).
  const uninstalledSrc = join(dir, 'packages/api/resources/uninstalled/src')
  mkdirSync(uninstalledSrc, { recursive: true })
  writeFileSync(
    join(dir, 'packages/api/resources/uninstalled/package.json'),
    JSON.stringify({
      name: '@molecule/api-resource-uninstalled',
      version: '1.0.0',
      type: 'module',
    }),
  )
  writeFileSync(join(uninstalledSrc, 'index.ts'), `export const OK = true\n`)

  return { dir, loaderSource }
}

describe('workspace-reference-loader', () => {
  it('parses and compares strict semver versions', () => {
    expect(parseSemver('1.27.0')).toEqual([1, 27, 0])
    expect(parseSemver('^1.27.0')).toBeNull()
    expect(parseSemver('1.27.0-beta.1')).toBeNull()
    expect(compareSemver('1.27.0', '1.26.0')).toBe(1)
    expect(compareSemver('1.26.0', '1.26.0')).toBe(0)
    expect(compareSemver('1.25.9', '1.26.0')).toBe(-1)
    expect(compareSemver('2.0.0', '1.99.99')).toBe(1)
  })

  it('collects pending @molecule/api-* packages from .changeset frontmatter', () => {
    const { dir } = makeFixture()
    writeFileSync(join(dir, '.changeset/README.md'), '---\n"@molecule/api-bond": patch\n---\n')
    expect([...scanPendingChangesetPackages(dir)]).toEqual(['@molecule/api-resource-notes'])
  })

  it('overlays only bumped/changeset packages while preserving published npm singletons', () => {
    const { dir, loaderSource } = makeFixture()
    const script = join(dir, 'lang/reference/check.mjs')
    writeFileSync(
      script,
      `import { SOURCE, bond } from '@molecule/api-bond'
import { MODELS, readBonded } from '@molecule/api-resource-ai-models'
import { ORIGIN } from '@molecule/api-resource-notes'

bond('openai')
console.log(JSON.stringify({ bondSource: SOURCE, models: MODELS, bonded: readBonded(), notesOrigin: ORIGIN }))
`,
    )

    const out = execFileSync(process.execPath, [script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: `--import=${pathToFileURL(loaderSource).href}`,
      },
    })
    expect(JSON.parse(out)).toEqual({
      bondSource: 'npm-bond',
      models: [{ id: 'gpt-6.3-astra-healthcare' }],
      bonded: ['openai'],
      notesOrigin: 'workspace-changeset',
    })
  })

  it('does not mask a missing package that is absent from reference/node_modules', () => {
    const { dir, loaderSource } = makeFixture()
    const script = join(dir, 'lang/reference/missing.mjs')
    writeFileSync(script, `import '@molecule/api-resource-uninstalled'\n`)

    expect(() =>
      execFileSync(process.execPath, [script], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${pathToFileURL(loaderSource).href}`,
        },
      }),
    ).toThrow(/ERR_MODULE_NOT_FOUND/)
  })
})
