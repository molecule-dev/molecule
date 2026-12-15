#!/usr/bin/env node
/* global console, process */
/**
 * Runs `typecheck:tests` scoped to workspaces in `FILTER` (from `affected-projects.mjs`),
 * falling back fail-closed to `--workspaces --if-present` when `FILTER` is empty
 * (scheduled runs, core/config changes, or unknown diff base).
 *
 * @module
 */
import { spawn } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Resolve all workspace entries `{ name, dir }` in `root` that define `scripts['typecheck:tests']`.
 *
 * @param root - Repository root directory.
 * @returns Sorted workspace entries with `typecheck:tests`.
 */
export function allTypecheckWorkspaces(root = ROOT) {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const out = []
  for (const pattern of rootPkg.workspaces ?? []) {
    for (const manifestRel of globSync(`${pattern}/package.json`, {
      cwd: root,
      exclude: ['**/node_modules/**'],
    })) {
      const manifestPath = join(root, manifestRel)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.name && manifest.scripts?.['typecheck:tests']) {
        out.push({ name: manifest.name, dir: dirname(manifestPath) })
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Determine which workspace package names inside `filter` define `scripts['typecheck:tests']`.
 *
 * @param filter - Space-separated project paths, or empty for full fleet.
 * @param root - Repository root directory.
 * @returns Execution plan.
 */
export function planTestTypecheck(filter, root = ROOT) {
  const paths = (filter ?? '').trim().split(/\s+/).filter(Boolean)
  if (paths.length === 0) return { mode: 'full', workspaces: [] }

  const workspaces = []
  for (const relPath of paths) {
    const manifestPath = join(root, relPath, 'package.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.name && manifest.scripts?.['typecheck:tests']) {
        workspaces.push(manifest.name)
      }
    } catch (_error) {
      return { mode: 'full', workspaces: [] }
    }
  }
  const unique = [...new Set(workspaces)].sort()
  if (unique.length === 0) return { mode: 'skip', workspaces: [] }
  return { mode: 'scoped', workspaces: unique }
}

/**
 * Run `npm run typecheck:tests` across `targets` with bounded parallelism.
 *
 * @param targets - Workspace `{ name, dir }` entries to check.
 * @param concurrency - Maximum concurrent child processes.
 * @returns List of failed `{ name, output }` entries.
 */
export async function runTypecheckParallel(targets, concurrency = availableParallelism()) {
  if (!targets.length) return []
  const maxWorkers = Math.max(1, Math.min(concurrency, targets.length))
  let next = 0
  const failures = []
  const runOne = ({ name, dir }) =>
    new Promise((resolve) => {
      const child = spawn('npm', ['run', 'typecheck:tests'], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      })
      let output = ''
      child.stdout.on('data', (chunk) => {
        output += chunk
      })
      child.stderr.on('data', (chunk) => {
        output += chunk
      })
      child.on('error', (error) => {
        resolve({ name, ok: false, output: String(error.message ?? error) })
      })
      child.on('close', (code) => {
        resolve({ name, ok: code === 0, output })
      })
    })
  const worker = async () => {
    for (;;) {
      const index = next++
      if (index >= targets.length) return
      const result = await runOne(targets[index])
      if (result.ok) {
        if (result.output.trim()) process.stdout.write(result.output)
      } else {
        failures.push(result)
      }
    }
  }
  await Promise.all(Array.from({ length: maxWorkers }, () => worker()))
  return failures.sort((a, b) => a.name.localeCompare(b.name))
}

if (isMainModule(import.meta.url)) {
  const plan = planTestTypecheck(process.env.FILTER)
  if (plan.mode === 'skip') {
    console.log('ci-typecheck-tests: 0 affected workspace(s) define typecheck:tests')
    process.exit(0)
  }
  const all = allTypecheckWorkspaces(ROOT)
  const wanted = plan.mode === 'full' ? null : new Set(plan.workspaces)
  const targets = wanted ? all.filter((entry) => wanted.has(entry.name)) : all
  const workers = Math.max(1, Math.min(availableParallelism(), targets.length))
  console.log(
    `ci-typecheck-tests: ${plan.mode === 'full' ? 'full fleet' : 'scoped'} — ${targets.length} workspace(s) (${workers} worker(s))`,
  )
  const failures = await runTypecheckParallel(targets, workers)
  if (failures.length) {
    for (const failure of failures) {
      console.error(`\n✗ ${failure.name} typecheck:tests failed:\n${failure.output}`)
    }
    process.exit(1)
  }
}
