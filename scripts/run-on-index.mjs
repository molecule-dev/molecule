#!/usr/bin/env node
/**
 * Runs whole-tree checks against the tree a commit carries, not the worktree.
 *
 *   node scripts/run-on-index.mjs "scripts/check-lockfile.js" "scripts/check-i18n-parity.js --check"
 *
 * Exports the index (`git checkout-index -a`, which honours a private
 * `GIT_INDEX_FILE` and a pathspec commit's temporary index) into a temporary
 * directory, links the checkout's `node_modules` into it, runs each command's
 * script from the export with the export as the working directory, and removes
 * the export. Each command is a script path relative to the repository root,
 * then its arguments, separated by spaces. Exits with the first failing
 * command's status; the rest still run, so one commit attempt reports every gap.
 *
 * The export has no `.git`: a check that reads another commit (the base it compares against)
 * finds the repository the export came from in `MOL_INDEX_REPO`.
 *
 * WHY: the pre-commit hook ran these checks over the shared worktree, which
 * holds more than the commit — another session's untracked package or unstaged
 * dependency. On 2026-11-13 two untracked bond packages (no lock file entry, no
 * LICENSE) refused every commit in the repository until their author finished.
 * The export is what a fresh clone and CI see. The scripts run as the commit
 * carries them too, so a staged change to a check is judged by that change.
 *
 * @module
 */

import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import console from 'node:console'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { aggregateRoot } from './lib/aggregate-root.mjs'
import { isMainModule } from './lib/is-main.mjs'

/**
 * Default worker cap when running multiple read-only whole-tree checks against one exported index.
 *
 * @param count - Number of commands queued.
 * @returns Positive integer worker count.
 */
function defaultConcurrency(count) {
  const configured = Number(process.env.MOL_RUN_ON_INDEX_CONCURRENCY)
  const cap =
    Number.isFinite(configured) && configured >= 1
      ? Math.floor(configured)
      : Math.min(6, Math.max(1, availableParallelism()))
  return Math.max(1, Math.min(count, cap))
}

/**
 * Executes one exported script asynchronously, either inheriting stdio (single-command mode) or
 * buffering stdout/stderr so parallel runs flush cleanly in declaration order.
 *
 * @param scriptPath - Absolute path to the exported script.
 * @param args - Arguments for the script.
 * @param options - Working directory, environment, and whether to inherit stdio.
 * @returns Exit code, optional spawn error/signal, and buffered stdout/stderr.
 */
function runCommand(scriptPath, args, { cwd, env, inherit }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env,
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    if (!inherit) {
      child.stdout?.on('data', (chunk) => stdout.push(chunk))
      child.stderr?.on('data', (chunk) => stderr.push(chunk))
    }
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    child.on('error', (error) =>
      finish({
        code: 1,
        error,
        signal: null,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      }),
    )
    child.on('close', (code, signal) =>
      finish({
        code: code ?? 1,
        error: null,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      }),
    )
  })
}

/**
 * Exports the index of `repo` into `dest` and links the checkout's
 * `node_modules`, so the exported scripts resolve the same packages.
 *
 * @param repo - The repository root.
 * @param dest - An empty directory.
 * @param files - NUL-delimited paths to export, or undefined for the whole tree.
 */
export function exportIndex(repo, dest, files) {
  execFileSync(
    'git',
    ['checkout-index', `--prefix=${dest}/`, ...(files === undefined ? ['-a'] : ['-z', '--stdin'])],
    { cwd: repo, input: files },
  )
  const localModules = join(repo, 'node_modules')
  const modules = existsSync(localModules)
    ? localModules
    : join(aggregateRoot(repo), 'node_modules')
  if (existsSync(modules)) symlinkSync(modules, join(dest, 'node_modules'), 'dir')
}

/**
 * Runs each command from an export of the index. Multiple read-only checks run concurrently up to
 * `concurrency` (default: up to 6 cores, overridable via `MOL_RUN_ON_INDEX_CONCURRENCY`) while
 * flushing output and picking the first failing exit status in declaration order.
 *
 * @param repo - The repository root.
 * @param commands - Each a script path relative to the root, then its arguments.
 * @param scope - Hook mode: 'tree' gives checks the staged path list, 'changed' exports
 * only changed files and prettier configuration for documentation commits.
 * @param [options] - Optional execution overrides.
 * @param [options.concurrency] - Maximum parallel commands.
 * @returns The first failing command's exit status, or 0.
 */
export async function runOnIndex(repo, commands, scope, { concurrency } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'molecule-index-'))
  let status = 0
  try {
    const tree = join(scratch, 'tree')
    mkdirSync(tree)
    const git = (args) => execFileSync('git', args, { cwd: repo, maxBuffer: 1 << 24 })
    const pathsFile = join(scratch, 'staged-paths')
    const base = process.env.MOL_PRECOMMIT_BASE
    const diff = (filters) =>
      git([
        'diff',
        '--cached',
        '-z',
        '--name-only',
        '--no-renames',
        ...filters,
        ...(base ? [base] : []),
      ])
    let files
    if (scope) writeFileSync(pathsFile, diff([]))
    if (scope === 'changed') {
      const config = git([
        'ls-files',
        '-z',
        '--',
        'scripts/check-index-files.mjs',
        'scripts/check-syntax.mjs',
        ':(glob)**/.prettier*',
        ':(glob)**/prettier.config.*',
        ':(glob)**/package.json',
      ])
      const present = diff(['--diff-filter=AMT'])
      files = [...new Set(`${config}${present}`.split('\0').filter(Boolean))].join('\0') + '\0'
    }
    exportIndex(repo, tree, files)
    const env = {
      ...process.env,
      MOL_INDEX_REPO: repo,
      ...(scope ? { MOL_INDEX_PATHS_FILE: pathsFile } : {}),
    }
    const workers =
      Number.isFinite(concurrency) && concurrency >= 1
        ? Math.min(commands.length, Math.floor(concurrency))
        : defaultConcurrency(commands.length)
    const inherit = workers <= 1
    const results = new Array(commands.length)
    let nextStart = 0
    let nextFlush = 0

    const flushReady = () => {
      while (nextFlush < results.length && results[nextFlush]) {
        const entry = results[nextFlush]
        if (entry.missing) {
          console.error(`run-on-index: the commit does not carry ${entry.script}`)
          status ||= 1
        } else {
          if (entry.stdout?.length) process.stdout.write(entry.stdout)
          if (entry.stderr?.length) process.stderr.write(entry.stderr)
          if (entry.code !== 0) {
            console.error(
              `run-on-index: ${entry.script} failed (${entry.error?.message ?? entry.signal ?? entry.code})`,
            )
            status ||= entry.code
          }
        }
        nextFlush++
      }
    }

    const worker = async () => {
      while (nextStart < commands.length) {
        const index = nextStart++
        const [script, ...args] = commands[index].split(' ').filter(Boolean)
        const scriptPath = join(tree, script)
        if (!existsSync(scriptPath)) {
          results[index] = { script, missing: true, code: 1 }
        } else {
          const out = await runCommand(scriptPath, args, { cwd: tree, env, inherit })
          results[index] = { script, missing: false, ...out }
        }
        flushReady()
      }
    }

    await Promise.all(Array.from({ length: Math.max(1, workers) }, () => worker()))
    flushReady()
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return status
}

if (isMainModule(import.meta.url)) {
  const commands = process.argv.slice(2)
  if (!commands.length) {
    console.error('usage: node scripts/run-on-index.mjs "<script> [args]" …')
    process.exit(2)
  }
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  process.exit(await runOnIndex(repo, commands, process.env.MOL_RUN_ON_INDEX))
}
