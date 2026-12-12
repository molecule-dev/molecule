#!/usr/bin/env node
/* global console, process */
/**
 * Runs `typecheck:tests` scoped to workspaces in `FILTER` (from `affected-projects.mjs`),
 * falling back fail-closed to `--workspaces --if-present` when `FILTER` is empty
 * (scheduled runs, core/config changes, or unknown diff base).
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainModule } from './lib/is-main.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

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

if (isMainModule(import.meta.url)) {
  const plan = planTestTypecheck(process.env.FILTER)
  if (plan.mode === 'skip') {
    console.log('ci-typecheck-tests: 0 affected workspace(s) define typecheck:tests')
    process.exit(0)
  }
  if (plan.mode === 'full') {
    console.log('ci-typecheck-tests: full fleet (--workspaces --if-present)')
    execFileSync('npm', ['run', 'typecheck:tests', '--workspaces', '--if-present'], {
      cwd: ROOT,
      stdio: 'inherit',
    })
  } else {
    console.log(`ci-typecheck-tests: scoped to ${plan.workspaces.length} workspace(s)`)
    const args = ['run', 'typecheck:tests', ...plan.workspaces.map((w) => `--workspace=${w}`)]
    execFileSync('npm', args, { cwd: ROOT, stdio: 'inherit' })
  }
}
