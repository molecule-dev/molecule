#!/usr/bin/env node
/* global console, process */
/**
 * Runs Prettier formatting checks scoped to files changed by the current push/PR,
 * falling back fail-closed to a full `npm run format:check` on scheduled runs,
 * missing diff bases, or changes to Prettier configuration / CI workflow.
 *
 * Checking all ~36k repository files took ~4.7 min on every single push/PR;
 * scoping to changed files runs in ~2 s while the daily scheduled CI run still
 * verifies the entire repository.
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const PRETTIER_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.css',
  '.scss',
  '.html',
  '.yml',
  '.yaml',
])

const FULL_CHECK_TRIGGERS = [
  /^\.prettierrc(?:\..+)?$/,
  /^\.prettierignore$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-format-check\.mjs$/,
]

/**
 * Decide whether to run a full format check or a scoped check on specific files.
 *
 * @param changedFiles - Repo-relative changed paths, or `null` when unknown.
 * @param fileExists - Predicate verifying a changed path exists on disk.
 * @returns Decision.
 */
export function planFormatCheck(
  changedFiles,
  fileExists = (relPath) => existsSync(join(ROOT, relPath)),
) {
  if (!Array.isArray(changedFiles)) {
    return {
      mode: 'full',
      files: [],
      reason: 'diff base unavailable or scheduled run (fail-closed)',
    }
  }
  if (changedFiles.some((file) => FULL_CHECK_TRIGGERS.some((re) => re.test(file)))) {
    return { mode: 'full', files: [], reason: 'formatter config or CI workflow changed' }
  }
  const files = changedFiles
    .filter((file) => PRETTIER_EXTENSIONS.has(extname(file).toLowerCase()) && fileExists(file))
    .sort()
  if (files.length === 0) {
    return { mode: 'skip', files: [], reason: 'no Prettier-formatted files changed' }
  }
  return { mode: 'scoped', files, reason: `scoped to ${files.length} changed file(s)` }
}

/**
 * Resolve repo-relative changed files for the current GitHub Actions event.
 *
 * @param env - Environment variables.
 * @param gitExec - Git command runner.
 * @returns Changed paths, or `null` to fail closed to full check.
 */
export function resolveChangedFiles(
  env = process.env,
  gitExec = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim(),
) {
  const event = env.GITHUB_EVENT_NAME ?? ''
  if (event === 'schedule' || event === 'workflow_dispatch') return null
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
    return null
  } else {
    try {
      base = gitExec('rev-parse', 'HEAD~1')
    } catch (_error) {
      return null
    }
  }

  try {
    const out = gitExec('diff', '--name-only', '--diff-filter=ACMR', base, 'HEAD')
    return out ? out.split('\n').filter(Boolean) : []
  } catch (_error) {
    return null
  }
}

if (isMainModule(import.meta.url)) {
  const plan = planFormatCheck(resolveChangedFiles())
  console.log(`ci-format-check: ${plan.mode} (${plan.reason})`)
  if (plan.mode === 'skip') process.exit(0)
  if (plan.mode === 'full') {
    execFileSync('npm', ['run', 'format:check'], { cwd: ROOT, stdio: 'inherit' })
  } else {
    // Pass files in chunks so large PRs never hit ARG_MAX.
    const CHUNK_SIZE = 200
    for (let i = 0; i < plan.files.length; i += CHUNK_SIZE) {
      const chunk = plan.files.slice(i, i + CHUNK_SIZE)
      execFileSync(
        join(ROOT, 'node_modules/.bin/prettier'),
        ['--check', '--ignore-unknown', ...chunk],
        {
          cwd: ROOT,
          stdio: 'inherit',
        },
      )
    }
  }
}
