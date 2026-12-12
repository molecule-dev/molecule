import { describe, expect, it } from 'vitest'

import { classifyLanguageScope, resolveChangedFiles } from '../ci-language-scope.mjs'

describe('ci-language-scope', () => {
  it('skips heavy Rust, Python, and Go contract jobs on TypeScript-only package edits', () => {
    expect(
      classifyLanguageScope([
        'packages/app/bonds/iap/revenuecat/src/provider.ts',
        'packages/api/bonds/push-notifications/fcm/src/provider.ts',
        'packages/api/ci/github-actions/package.json',
        'package-lock.json',
      ]),
    ).toMatchObject({ rust: false, python: false, go: false })
  })

  it('enables only the changed language contract job for language-specific edits', () => {
    expect(classifyLanguageScope(['rust/crates/molecule-api/src/lib.rs'])).toMatchObject({
      rust: true,
      python: false,
      go: false,
    })
    expect(classifyLanguageScope(['python/src/molecule/api/server.py'])).toMatchObject({
      rust: false,
      python: true,
      go: false,
    })
    expect(classifyLanguageScope(['go/infrastructure/defaultbonds/server.go'])).toMatchObject({
      rust: false,
      python: false,
      go: true,
    })
  })

  it('enables affected language jobs when shared CI media/model helper scripts change', () => {
    expect(classifyLanguageScope(['scripts/download-bge-onnx.sh'])).toMatchObject({
      rust: true,
      python: true,
      go: false,
    })
    expect(classifyLanguageScope(['scripts/prepare-ci-ffmpeg.sh'])).toMatchObject({
      rust: true,
      python: true,
      go: true,
    })
  })

  it('fails closed (enables all three) on ci.yml edits, empty diffs, or unknown change sets', () => {
    expect(classifyLanguageScope(['.github/workflows/ci.yml'])).toMatchObject({
      rust: true,
      python: true,
      go: true,
    })
    expect(classifyLanguageScope(['scripts/ci-language-scope.mjs'])).toMatchObject({
      rust: true,
      python: true,
      go: true,
    })
    expect(classifyLanguageScope([])).toMatchObject({ rust: true, python: true, go: true })
    expect(classifyLanguageScope(null)).toMatchObject({ rust: true, python: true, go: true })
  })

  it('returns null (full backstop) on schedule, workflow_dispatch, new branch push, or diff errors', () => {
    const fakeGit = () => 'packages/api/core/bond/src/index.ts'
    expect(resolveChangedFiles({ GITHUB_EVENT_NAME: 'schedule' }, fakeGit)).toBeNull()
    expect(resolveChangedFiles({ GITHUB_EVENT_NAME: 'workflow_dispatch' }, fakeGit)).toBeNull()
    expect(
      resolveChangedFiles(
        {
          GITHUB_EVENT_NAME: 'push',
          GITHUB_EVENT_BEFORE: '0000000000000000000000000000000000000000',
        },
        fakeGit,
      ),
    ).toBeNull()
    expect(
      resolveChangedFiles(
        { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: 'a'.repeat(40) },
        () => {
          throw new Error('bad object')
        },
      ),
    ).toBeNull()
    expect(
      resolveChangedFiles(
        { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_BEFORE: 'a'.repeat(40) },
        fakeGit,
      ),
    ).toEqual(['packages/api/core/bond/src/index.ts'])
  })
})
