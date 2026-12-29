import { readFileSync } from 'node:fs'
import { URL } from 'node:url'

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { classifyLanguageScope, resolveChangedFiles } from '../ci-language-scope.mjs'

const ALL_LANGUAGES = [
  'rust',
  'python',
  'go',
  'elixir',
  'java',
  'ruby',
  'csharp',
  'php',
  'swift',
  'flutter',
  'kotlin',
]
const ALL_FALSE = Object.fromEntries(ALL_LANGUAGES.map((lang) => [lang, false]))
const ALL_TRUE = Object.fromEntries(ALL_LANGUAGES.map((lang) => [lang, true]))

describe('ci-language-scope', () => {
  it('skips heavy runtime parity/contract jobs on TypeScript-only package edits', () => {
    expect(
      classifyLanguageScope([
        'packages/app/bonds/iap/revenuecat/src/provider.ts',
        'packages/api/bonds/push-notifications/fcm/src/provider.ts',
        'packages/api/ci/github-actions/package.json',
        'package-lock.json',
      ]),
    ).toMatchObject(ALL_FALSE)
  })

  it('skips heavy rust/python/go contract jobs when only TS version-bump parity.json files change', () => {
    expect(
      classifyLanguageScope([
        'packages/api/core/utilities/validation/package.json',
        'packages/api/core/utilities/validation/CHANGELOG.md',
        'rust/parity.json',
        'python/parity.json',
        'go/parity.json',
      ]),
    ).toMatchObject(ALL_FALSE)

    // Parity scripts themselves still trigger their runtime suite.
    expect(classifyLanguageScope(['rust/scripts/parity.py'])).toMatchObject({
      ...ALL_FALSE,
      rust: true,
    })
    expect(classifyLanguageScope(['python/scripts/parity.py'])).toMatchObject({
      ...ALL_FALSE,
      python: true,
    })
    expect(classifyLanguageScope(['go/scripts/parity.py'])).toMatchObject({
      ...ALL_FALSE,
      go: true,
    })

    // Other languages validate parity.json inside their gated parity jobs, so they still run.
    expect(
      classifyLanguageScope([
        'elixir/parity.json',
        'java/parity.json',
        'ruby/parity.json',
        'csharp/parity.json',
        'php/parity.json',
      ]),
    ).toMatchObject({
      ...ALL_FALSE,
      elixir: true,
      java: true,
      ruby: true,
      csharp: true,
      php: true,
    })
  })

  it('enables only the changed language job for language-specific edits', () => {
    expect(classifyLanguageScope(['rust/crates/molecule-api/src/lib.rs'])).toMatchObject({
      ...ALL_FALSE,
      rust: true,
    })
    expect(classifyLanguageScope(['python/src/molecule/api/server.py'])).toMatchObject({
      ...ALL_FALSE,
      python: true,
    })
    expect(classifyLanguageScope(['go/infrastructure/defaultbonds/server.go'])).toMatchObject({
      ...ALL_FALSE,
      go: true,
    })
    expect(classifyLanguageScope(['elixir/apps/molecule_core/lib/bond.ex'])).toMatchObject({
      ...ALL_FALSE,
      elixir: true,
    })
    expect(classifyLanguageScope(['java/core/src/main/java/Bond.java'])).toMatchObject({
      ...ALL_FALSE,
      java: true,
    })
    expect(classifyLanguageScope(['ruby/lib/molecule/bond.rb'])).toMatchObject({
      ...ALL_FALSE,
      ruby: true,
    })
    expect(classifyLanguageScope(['csharp/Molecule.Core/Bond.cs'])).toMatchObject({
      ...ALL_FALSE,
      csharp: true,
    })
    expect(classifyLanguageScope(['php/src/Bond.php'])).toMatchObject({
      ...ALL_FALSE,
      php: true,
    })
    expect(classifyLanguageScope(['swift/Sources/MoleculeCore/Bond.swift'])).toMatchObject({
      ...ALL_FALSE,
      swift: true,
    })
    expect(classifyLanguageScope(['flutter/packages/molecule_core/lib/bond.dart'])).toMatchObject({
      ...ALL_FALSE,
      flutter: true,
    })
    expect(classifyLanguageScope(['kotlin/src/commonMain/kotlin/Bond.kt'])).toMatchObject({
      ...ALL_FALSE,
      kotlin: true,
    })
  })

  it('enables affected language jobs when shared CI media/model or reference-loader helpers change', () => {
    expect(classifyLanguageScope(['scripts/download-bge-onnx.sh'])).toMatchObject({
      ...ALL_FALSE,
      rust: true,
      python: true,
    })
    expect(classifyLanguageScope(['scripts/prepare-ci-ffmpeg.sh'])).toMatchObject({
      ...ALL_FALSE,
      rust: true,
      python: true,
      go: true,
    })
    expect(classifyLanguageScope(['scripts/lib/workspace-reference-loader.mjs'])).toMatchObject({
      ...ALL_FALSE,
      elixir: true,
      java: true,
      ruby: true,
      csharp: true,
      php: true,
    })
  })

  it('fails closed (enables every runtime) on ci.yml edits, empty diffs, or unknown change sets', () => {
    expect(classifyLanguageScope(['.github/workflows/ci.yml'])).toMatchObject(ALL_TRUE)
    expect(classifyLanguageScope(['scripts/ci-language-scope.mjs'])).toMatchObject(ALL_TRUE)
    expect(classifyLanguageScope([])).toMatchObject(ALL_TRUE)
    expect(classifyLanguageScope(null)).toMatchObject(ALL_TRUE)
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

  it('gates every heavy multi-runtime job in ci.yml behind changes outputs and bounds timeouts', () => {
    const workflow = parse(
      readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    )
    for (const lang of ALL_LANGUAGES) {
      expect(workflow.jobs.changes.outputs[lang]).toBe(`\${{ steps.scope.outputs.${lang} }}`)
    }
    const gatedJobs = [
      ['python-contract', 'python'],
      ['rust-contract', 'rust'],
      ['go-contract', 'go'],
      ['elixir-parity', 'elixir'],
      ['java-parity', 'java'],
      ['ruby-parity', 'ruby'],
      ['csharp-parity', 'csharp'],
      ['php-parity', 'php'],
      ['swift-parity', 'swift'],
      ['swift-parity-macos', 'swift'],
      ['flutter-parity', 'flutter'],
      ['kotlin-parity', 'kotlin'],
    ]
    for (const [jobName, outputName] of gatedJobs) {
      const job = workflow.jobs[jobName]
      expect(job.needs, `${jobName} must depend on changes`).toBe('changes')
      expect(job.if, `${jobName} must preserve schedule backstop`).toContain(
        "github.event_name == 'schedule'",
      )
      expect(job.if, `${jobName} must check changes.outputs.${outputName}`).toContain(
        `needs.changes.outputs.${outputName} == 'true'`,
      )
      expect(job['timeout-minutes'], `${jobName} must set timeout-minutes`).toBeGreaterThan(0)
    }
    expect(workflow.jobs['rust-contract']['timeout-minutes']).toBeGreaterThanOrEqual(90)
  })

  it('pairs every Apple Silicon macOS job in ci.yml with a macos-15-intel fallback job', () => {
    const workflow = parse(
      readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    )
    const appleSiliconJobs = Object.entries(workflow.jobs).filter(
      ([, job]) =>
        typeof job['runs-on'] === 'string' && /^macos-(?!.*-intel$)/.test(job['runs-on']),
    )
    expect(appleSiliconJobs.length).toBeGreaterThan(0)
    for (const [jobName, job] of appleSiliconJobs) {
      expect(job['runs-on'], `${jobName} must pin macos-15`).toBe('macos-15')
      const fallbackName = `${jobName}-intel`
      const fallback = workflow.jobs[fallbackName]
      expect(fallback, `${jobName} must define paired fallback job ${fallbackName}`).toBeDefined()
      expect(fallback['runs-on'], `${fallbackName} must target macos-15-intel`).toBe(
        'macos-15-intel',
      )
      expect(
        fallback['timeout-minutes'],
        `${fallbackName} must set timeout-minutes`,
      ).toBeGreaterThan(0)
      const needs = Array.isArray(fallback.needs)
        ? fallback.needs
        : fallback.needs
          ? [fallback.needs]
          : []
      expect(needs, `${fallbackName} must depend on ${jobName}`).toContain(jobName)
      if (job.needs === 'changes' || (Array.isArray(job.needs) && job.needs.includes('changes'))) {
        expect(needs, `${fallbackName} must depend on changes`).toContain('changes')
      }
      expect(
        fallback.if,
        `${fallbackName} must use always() so cancelled runner acquisition still triggers it`,
      ).toContain('always()')
      expect(
        fallback.if,
        `${fallbackName} must not use !cancelled() (GitHub treats an upstream cancelled job as cancelled() == true)`,
      ).not.toContain('!cancelled()')
      expect(fallback.if, `${fallbackName} must trigger when ${jobName} fails`).toContain(
        `needs.${jobName}.result == 'failure'`,
      )
      expect(fallback.if, `${fallbackName} must trigger when ${jobName} is cancelled`).toContain(
        `needs.${jobName}.result == 'cancelled'`,
      )
      expect(fallback.if, `${fallbackName} must preserve schedule backstop`).toContain(
        "github.event_name == 'schedule'",
      )
    }
  })
})
