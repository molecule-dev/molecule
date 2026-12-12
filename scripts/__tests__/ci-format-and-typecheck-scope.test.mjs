/**
 * Tests for CI format-check and test-typecheck scoping (`ci-format-check.mjs`,
 * `ci-typecheck-tests.mjs`): small changes stay scoped, while scheduled runs,
 * config edits, or unknown diff bases fail closed to the full-fleet check.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { planFormatCheck, resolveChangedFiles } from '../ci-format-check.mjs'
import { planTestTypecheck } from '../ci-typecheck-tests.mjs'

describe('ci-format-check scoping', () => {
  it('fails closed to full check when changed files are unknown or config changed', () => {
    expect(planFormatCheck(null).mode).toBe('full')
    expect(planFormatCheck(['.prettierrc', 'packages/a/src/index.ts'], () => true).mode).toBe(
      'full',
    )
    expect(planFormatCheck(['.github/workflows/ci.yml'], () => true).mode).toBe('full')
    expect(planFormatCheck(['package-lock.json'], () => true).mode).toBe('full')
  })

  it('scopes to existing Prettier-supported files and skips non-Prettier changes', () => {
    const scoped = planFormatCheck(
      ['packages/a/src/index.ts', 'rust/crates/foo/src/lib.rs', 'packages/b/README.md'],
      (file) => file !== 'packages/b/README.md',
    )
    expect(scoped.mode).toBe('scoped')
    expect(scoped.files).toEqual(['packages/a/src/index.ts'])

    const skipped = planFormatCheck(['rust/crates/foo/src/lib.rs', 'go/pkg/a.go'], () => true)
    expect(skipped.mode).toBe('skip')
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
})
