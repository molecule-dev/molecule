#!/usr/bin/env node
/* global console, process */
/**
 * Determines which heavy multi-container backend contract suites (`rust`, `python`, `go`)
 * must run for the current GitHub Actions CI event.
 *
 * Fast cross-language drift checks (`python-parity`, `go-parity`, `rust-parity`) run
 * unconditionally on every push and pull request. The heavy multi-container contract jobs
 * (`python-contract`, `go-contract`, `rust-contract`) test their respective language
 * runtimes against pinned published npm packages, so on push/PR events they only need to
 * run when files affecting that language runtime or its CI workflow changed — while the
 * daily `schedule` backstop always runs all three.
 *
 * Fail-closed: any missing/unreachable diff base, empty diff, non-push/PR event, or edit
 * to `.github/workflows/ci.yml` or this script sets every language output to `true`.
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const GLOBAL_WORKFLOW_PATTERNS = [
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-language-scope\.mjs$/,
]

const LANGUAGE_PATTERNS = {
  rust: [
    /^rust\//,
    /^scripts\/(?:download-bge-onnx|download-embeddinggemma-onnx|install-tesseract-ci|prepare-ci-ffmpeg)\.sh$/,
  ],
  python: [
    /^python\//,
    /^scripts\/(?:download-bge-onnx|download-embeddinggemma-onnx|install-tesseract-ci|prepare-ci-ffmpeg)\.sh$/,
  ],
  go: [/^go\//, /^scripts\/(?:install-tesseract-ci|prepare-ci-ffmpeg)\.sh$/],
}

/**
 * Classifies which backend contract suites must run for a list of repo-relative changed paths.
 *
 * @param changedFiles - Changed file paths relative to repo root, or `null` when unknown.
 * @returns Scope flags `{ rust, python, go }` plus a human-readable reason.
 */
export function classifyLanguageScope(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      rust: true,
      python: true,
      go: true,
      reason: 'unknown or empty changed-file set (fail-closed)',
    }
  }
  if (changedFiles.some((file) => GLOBAL_WORKFLOW_PATTERNS.some((re) => re.test(file)))) {
    return {
      rust: true,
      python: true,
      go: true,
      reason: 'CI workflow or language-scope script changed',
    }
  }
  const rust = changedFiles.some((file) => LANGUAGE_PATTERNS.rust.some((re) => re.test(file)))
  const python = changedFiles.some((file) => LANGUAGE_PATTERNS.python.some((re) => re.test(file)))
  const go = changedFiles.some((file) => LANGUAGE_PATTERNS.go.some((re) => re.test(file)))
  return {
    rust,
    python,
    go,
    reason: `scoped from ${changedFiles.length} changed file(s)`,
  }
}

/**
 * Resolves changed files for the active GitHub Actions event, returning `null` whenever
 * the diff cannot be determined reliably so the caller fails closed.
 *
 * @param env - Environment map (defaults to `process.env`).
 * @param gitExec - Optional git runner override for testing.
 * @returns Repo-relative changed file paths, or `null` to run all suites.
 */
export function resolveChangedFiles(
  env = process.env,
  gitExec = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim(),
) {
  const event = env.GITHUB_EVENT_NAME ?? ''
  let base
  if (event === 'pull_request') {
    const baseRef = env.GITHUB_BASE_REF
    if (!baseRef) return null
    try {
      base = gitExec('merge-base', `origin/${baseRef}`, 'HEAD')
    } catch (_error) {
      return null
    }
  } else if (event === 'push') {
    const before = env.GITHUB_EVENT_BEFORE
    if (!before || /^0+$/.test(before)) return null
    base = before
  } else if (event) {
    // schedule, workflow_dispatch, etc. → always run full backstop
    return null
  } else {
    try {
      base = gitExec('rev-parse', 'HEAD~1')
    } catch (_error) {
      return null
    }
  }

  try {
    const out = gitExec('diff', '--name-only', base, 'HEAD')
    return out ? out.split('\n').filter(Boolean) : []
  } catch (_error) {
    return null
  }
}

if (isMainModule(import.meta.url)) {
  const changed = resolveChangedFiles()
  const scope = classifyLanguageScope(changed)
  console.error(
    `ci-language-scope: rust=${scope.rust} python=${scope.python} go=${scope.go} (${scope.reason})`,
  )
  process.stdout.write(`rust=${scope.rust}\npython=${scope.python}\ngo=${scope.go}\n`)
}
