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
import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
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
  '.svelte',
  '.vue',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.yml',
  '.yaml',
  '.graphql',
  '.gql',
])

const PRETTIER_DOTFILES = new Set(['.prettierrc'])

/**
 * Whether a repository-relative path is a candidate for Prettier formatting checks.
 *
 * @param file - Repository-relative file path.
 * @returns True when Prettier knows how to check the file.
 */
function isPrettierCandidate(file) {
  return (
    PRETTIER_EXTENSIONS.has(extname(file).toLowerCase()) || PRETTIER_DOTFILES.has(basename(file))
  )
}

const FULL_CHECK_TRIGGERS = [
  /^\.prettierrc(?:\..+)?$/,
  /^\.prettierignore$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-format-check\.mjs$/,
]

/**
 * Whether `path` exists as a regular file (never a symlink — Prettier refuses explicitly passed
 * symbolic links such as `CLAUDE.md -> AGENTS.md`).
 *
 * @param fullPath - Absolute file path.
 * @returns True when `fullPath` is a regular file.
 */
function isRegularFile(fullPath) {
  try {
    return existsSync(fullPath) && lstatSync(fullPath).isFile()
  } catch (_error) {
    // Missing or unreadable paths cannot be regular files.
    return false
  }
}

/**
 * Decide whether to run a full format check or a scoped check on specific files.
 *
 * @param changedFiles - Repo-relative changed paths, or `null` when unknown.
 * @param fileExists - Predicate verifying a changed path exists as a regular file on disk.
 * @returns Decision.
 */
export function planFormatCheck(
  changedFiles,
  fileExists = (relPath) => isRegularFile(join(ROOT, relPath)),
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
  const files = changedFiles.filter((file) => isPrettierCandidate(file) && fileExists(file)).sort()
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

/**
 * Lists all tracked and non-ignored repository files eligible for Prettier formatting checks.
 *
 * @param [root] - Repository root directory.
 * @returns Sorted repository-relative paths, or `null` when git listing fails.
 */
export function listRepositoryFormatFiles(root = ROOT) {
  try {
    const out = execFileSync(
      'git',
      ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        encoding: 'utf8',
        maxBuffer: 1 << 26,
      },
    )
    return out
      .split('\0')
      .filter((file) => file && isPrettierCandidate(file) && isRegularFile(join(root, file)))
      .sort()
  } catch (_error) {
    return null
  }
}

/**
 * Runs `prettier --check --ignore-unknown` across `files` in parallel chunks so large waves and
 * full-repository format checks utilize every available CPU core instead of single-threading.
 *
 * @param files - Repository-relative file paths to check.
 * @param [options] - Execution options.
 * @param [options.root] - Repository root directory.
 * @param [options.concurrency] - Maximum concurrent Prettier worker processes.
 * @param [options.chunkSize] - Maximum files passed to each Prettier invocation.
 * @param [options.prettierBin] - Override path to the Prettier CLI executable (for tests).
 * @returns Result object indicating success and any failed chunks with captured output.
 */
export async function runPrettierParallel(
  files,
  {
    root = ROOT,
    concurrency = Math.min(8, Math.max(1, availableParallelism())),
    chunkSize = 1500,
    prettierBin = join(root, 'node_modules/.bin/prettier'),
  } = {},
) {
  if (files.length === 0) return { ok: true, failures: [] }
  const workers = Math.max(1, Math.min(concurrency, files.length))
  const effectiveChunk = Math.min(chunkSize, Math.max(20, Math.ceil(files.length / (workers * 2))))
  const chunks = []
  for (let i = 0; i < files.length; i += effectiveChunk) {
    chunks.push(files.slice(i, i + effectiveChunk))
  }
  const actualWorkers = Math.min(workers, chunks.length)
  let next = 0
  const failures = []

  const runChunk = (chunk) =>
    new Promise((resolve) => {
      const child = spawn(prettierBin, ['--check', '--ignore-unknown', ...chunk], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const stdout = []
      const stderr = []
      child.stdout?.on('data', (d) => stdout.push(d))
      child.stderr?.on('data', (d) => stderr.push(d))
      child.on('error', (error) => resolve({ code: 1, output: `${error.message}\n` }))
      child.on('close', (code) =>
        resolve({
          code: code ?? 1,
          output: Buffer.concat([...stdout, ...stderr]).toString('utf8'),
        }),
      )
    })

  await Promise.all(
    Array.from({ length: actualWorkers }, async () => {
      while (next < chunks.length) {
        const index = next++
        const result = await runChunk(chunks[index])
        if (result.code !== 0) {
          failures.push({ index, output: result.output })
        }
      }
    }),
  )

  failures.sort((a, b) => a.index - b.index)
  return { ok: failures.length === 0, failures }
}

if (isMainModule(import.meta.url)) {
  const plan = planFormatCheck(resolveChangedFiles())
  console.log(`ci-format-check: ${plan.mode} (${plan.reason})`)
  if (plan.mode === 'skip') process.exit(0)
  let files = plan.files
  if (plan.mode === 'full') {
    const allFiles = listRepositoryFormatFiles(ROOT)
    if (!allFiles) {
      execFileSync('npm', ['run', 'format:check'], { cwd: ROOT, stdio: 'inherit' })
      process.exit(0)
    }
    files = allFiles
  }
  const { ok, failures } = await runPrettierParallel(files, { root: ROOT })
  if (!ok) {
    for (const failure of failures) {
      if (failure.output) process.stderr.write(failure.output)
    }
    process.exit(1)
  }
  console.log(`ci-format-check: all ${files.length} candidate file(s) use Prettier code style`)
}
