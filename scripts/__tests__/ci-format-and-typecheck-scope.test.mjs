/**
 * Tests for CI format-check and test-typecheck scoping (`ci-format-check.mjs`,
 * `ci-typecheck-tests.mjs`): small changes stay scoped, while scheduled runs,
 * config edits, or unknown diff bases fail closed to the full-fleet check.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  listRepositoryFormatFiles,
  planFormatCheck,
  resolveChangedFiles,
  runPrettierParallel,
} from '../ci-format-check.mjs'
import { planTestTypecheck, runTypecheckParallel } from '../ci-typecheck-tests.mjs'

describe('ci-format-check scoping', () => {
  it('fails closed to full check when changed files are unknown or config changed', () => {
    expect(planFormatCheck(null).mode).toBe('full')
    expect(planFormatCheck(['.prettierrc', 'packages/a/src/index.ts'], () => true).mode).toBe(
      'full',
    )
    expect(planFormatCheck(['.github/workflows/ci.yml'], () => true).mode).toBe('full')
    expect(planFormatCheck(['package-lock.json'], () => true).mode).toBe('full')
  })

  it('scopes to existing Prettier-supported files (including Svelte) and skips non-Prettier changes', () => {
    const scoped = planFormatCheck(
      [
        'packages/a/src/index.ts',
        'packages/a/src/Button.svelte',
        'rust/crates/foo/src/lib.rs',
        'packages/b/README.md',
      ],
      (file) => file !== 'packages/b/README.md',
    )
    expect(scoped.mode).toBe('scoped')
    expect(scoped.files).toEqual(['packages/a/src/Button.svelte', 'packages/a/src/index.ts'])

    const skipped = planFormatCheck(['rust/crates/foo/src/lib.rs', 'go/pkg/a.go'], () => true)
    expect(skipped.mode).toBe('skip')
  })

  it('runs Prettier chunks in parallel and reports unformatted files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-fmt-parallel-'))
    try {
      writeFileSync(join(root, '.prettierrc'), '{"semi":false,"singleQuote":true}\n')
      const good = join(root, 'good.ts')
      const bad = join(root, 'bad.ts')
      writeFileSync(good, 'export const ok = true\n')
      writeFileSync(bad, 'export   const   bad=1;;;\n')
      const prettierBin = join(import.meta.dirname, '../../node_modules/.bin/prettier')

      const pass = await runPrettierParallel(['good.ts'], { root, concurrency: 2, prettierBin })
      expect(pass.ok).toBe(true)

      const fail = await runPrettierParallel(['good.ts', 'bad.ts'], {
        root,
        concurrency: 2,
        chunkSize: 1,
        prettierBin,
      })
      expect(fail.ok).toBe(false)
      expect(fail.failures.map((f) => f.output).join('\n')).toContain('bad.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('skips symlinks in listRepositoryFormatFiles so Prettier never rejects CLAUDE.md-style links', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-fmt-symlink-'))
    try {
      writeFileSync(join(root, 'AGENTS.md'), '# Agents\n')
      symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'))
      execFileSync('git', ['-C', root, 'init', '-q'])
      execFileSync('git', ['-C', root, 'add', 'AGENTS.md', 'CLAUDE.md'])
      expect(listRepositoryFormatFiles(root)).toEqual(['AGENTS.md'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('returns null (full check) on schedule events or missing push before-SHA', () => {
    expect(resolveChangedFiles({ GITHUB_EVENT_NAME: 'schedule' })).toBeNull()
    expect(
      resolveChangedFiles({
        GITHUB_EVENT_NAME: 'push',
        GITHUB_EVENT_BEFORE: '0000000000000000000000000000000000000000',
      }),
    ).toBeNull()
    expect(
      resolveChangedFiles(
        { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: 'abc1234' },
        () => 'packages/a/src/index.ts\n',
      ),
    ).toEqual(['packages/a/src/index.ts'])
  })
})

describe('ci-typecheck-tests scoping', () => {
  it('fails closed to full fleet when FILTER is empty', () => {
    expect(planTestTypecheck('')).toEqual({ mode: 'full', workspaces: [] })
    expect(planTestTypecheck(undefined)).toEqual({ mode: 'full', workspaces: [] })
  })

  it('selects only affected workspaces defining typecheck:tests', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-tc-scope-'))
    try {
      mkdirSync(join(root, 'packages/a'), { recursive: true })
      mkdirSync(join(root, 'packages/b'), { recursive: true })
      writeFileSync(
        join(root, 'packages/a/package.json'),
        JSON.stringify({ name: '@molecule/a', scripts: { 'typecheck:tests': 'tsc --noEmit' } }),
      )
      writeFileSync(
        join(root, 'packages/b/package.json'),
        JSON.stringify({ name: '@molecule/b', scripts: { build: 'tsc' } }),
      )

      expect(planTestTypecheck('packages/a packages/b scripts/__tests__', root)).toEqual({
        mode: 'scoped',
        workspaces: ['@molecule/a'],
      })
      expect(planTestTypecheck('packages/b scripts/__tests__', root)).toEqual({
        mode: 'skip',
        workspaces: [],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('runs workspace typecheck:tests in parallel and reports failing workspaces', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-tc-parallel-'))
    try {
      for (const [name, script] of [
        ['@molecule/ok1', 'node -e "process.exit(0)"'],
        ['@molecule/ok2', 'node -e "process.exit(0)"'],
        ['@molecule/bad', 'node -e "console.error(\'TS2322 bad\'); process.exit(1)"'],
      ]) {
        const dir = join(root, name.split('/')[1])
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'package.json'),
          JSON.stringify({ name, scripts: { 'typecheck:tests': script } }),
        )
      }
      const failures = await runTypecheckParallel(
        [
          { name: '@molecule/ok1', dir: join(root, 'ok1') },
          { name: '@molecule/ok2', dir: join(root, 'ok2') },
          { name: '@molecule/bad', dir: join(root, 'bad') },
        ],
        3,
      )
      expect(failures).toHaveLength(1)
      expect(failures[0].name).toBe('@molecule/bad')
      expect(failures[0].output).toContain('TS2322 bad')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
