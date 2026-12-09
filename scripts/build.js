#!/usr/bin/env node
/* global console, process */

/**
 * Topological build script for molecule packages.
 *
 * Resolves inter-package dependencies and builds in the correct order,
 * running packages within each depth level concurrently.
 * Skips packages whose dist/ is already newer than src/.
 */

import { spawn } from 'node:child_process'
import {
  existsSync,
  globSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import typescript from 'typescript'

const MAX_CONCURRENCY = availableParallelism()

const packages = new Map()

/**
 * Recursively scan directories for molecule packages with build scripts.
 *
 * @param dir - Directory to scan.
 * @param depth - Current recursion depth.
 */
function scan(dir, depth) {
  if (depth > 6) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directory (permissions, a race with a concurrent clean): there
    // is nothing to discover here, and the scan of every other path stands.
    return
  }

  if (entries.some((e) => e.name === 'package.json')) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'))
      if (pkg.name?.startsWith('@molecule/') && pkg.scripts?.build) {
        const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }
        const molDeps = Object.keys(allDeps).filter((d) => d.startsWith('@molecule/'))
        // An optional peer is an install-time requirement on a package the app may not have
        // (a binding's routing bonds, which peer back on it), not an import: like a
        // devDependency, it orders the build unless it closes a cycle.
        const optional = (d) => pkg.peerDependenciesMeta?.[d]?.optional === true
        const hardDeps = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }).filter(
          (d) =>
            d.startsWith('@molecule/') && (pkg.dependencies?.[d] !== undefined || !optional(d)),
        )
        packages.set(pkg.name, {
          path: dir,
          deps: molDeps,
          hardDeps,
          buildScript: pkg.scripts.build,
        })
      }
    } catch (_error) {
      // A package.json that is absent or unparseable is simply not a buildable
      // @molecule package — the discovery scan walks every directory, so most
      // of what it opens legitimately is not one.
    }
  }

  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      !entry.name.startsWith('.') &&
      entry.name !== 'node_modules' &&
      entry.name !== 'dist'
    ) {
      scan(join(dir, entry.name), depth + 1)
    }
  }
}

/**
 * Get the newest mtime of any file in a directory, recursively.
 *
 * @param dir - Directory to check.
 * @returns Newest mtime in ms, or 0 if directory doesn't exist.
 */
function newestMtime(dir) {
  if (!existsSync(dir)) return 0
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtime(full))
    } else {
      newest = Math.max(newest, statSync(full).mtimeMs)
    }
  }
  return newest
}

/**
 * Left in dist/ by a build that failed. Compilers write output before they report errors
 * (tsc does), so without it the failed package's dist/ is newer than its src/ and the next run
 * skipped it and exited 0 (2026-11-16: the second build of a package whose dependencies were not
 * installed reported "0 built, 5 skipped (up-to-date)"). A successful build removes it.
 */
const FAILED_MARKER = '.build-failed'

/**
 * Records the outcome of a package's build: a failure leaves FAILED_MARKER in its dist/ (when the
 * build left a dist/ at all), a success removes it.
 *
 * @param pkgDir - Package root directory.
 * @param ok - Whether the build succeeded.
 */
function recordBuildOutcome(pkgDir, ok) {
  const marker = join(pkgDir, 'dist', FAILED_MARKER)
  if (ok) rmSync(marker, { force: true })
  else if (existsSync(join(pkgDir, 'dist'))) writeFileSync(marker, '')
}

/** The tools whose build reads nothing outside the package's own source. */
const OWN_SOURCE_TOOLS = new Set(['tsc', 'ngc', 'tsdown', 'svelte-check', 'svelte-package'])

/**
 * Whether a package's build runs nothing but its own compiler and packager, so its output
 * depends on its source alone. Any other build may read what a dependency's build wrote.
 *
 * @param buildScript - The package's `build` script.
 * @returns True when every command of the script is one of those tools.
 */
function readsOnlyOwnSource(buildScript) {
  return (
    typeof buildScript === 'string' &&
    buildScript.split('&&').every((command) => OWN_SOURCE_TOOLS.has(command.trim().split(/\s+/)[0]))
  )
}

/**
 * Check whether a package's dist/ is up-to-date relative to its src/ and, for a build that runs
 * more than the compiler, to what its dependencies' builds wrote.
 *
 * @param pkgDir - Package root directory.
 * @param readsDependencyOutput - Whether the build may read a dependency's output.
 * @param dependencyDirs - Root directories of the workspace packages it depends on.
 * @returns True if dist is newer than src (and than every dependency's dist), so the build can
 *   be skipped.
 */
function isUpToDate(pkgDir, readsDependencyOutput, dependencyDirs) {
  const distDir = join(pkgDir, 'dist')
  const srcDir = join(pkgDir, 'src')
  const tsconfigFile = join(pkgDir, 'tsconfig.json')
  if (!existsSync(distDir)) return false
  if (existsSync(join(distDir, FAILED_MARKER))) return false
  const distTime = newestMtime(distDir)
  if (distTime === 0) return false
  const srcTime = newestMtime(srcDir)
  const tsconfigTime = existsSync(tsconfigFile) ? statSync(tsconfigFile).mtimeMs : 0
  if (distTime <= Math.max(srcTime, tsconfigTime)) return false
  // The React Native UI bond's build lists the classes the Tailwind bond's built stylesheet asks
  // for. On 2026-12-07 that list was hours stale while the bond's own source had not changed: the
  // bond's test caught it, and no build reported it.
  if (readsDependencyOutput) {
    for (const dependencyDir of dependencyDirs) {
      if (newestMtime(join(dependencyDir, 'dist')) > distTime) return false
    }
  }
  return true
}

/**
 * Build a single package by running its own `build` script (tsc, ngc, a compound
 * `svelte-check … && svelte-package …`, etc.). `npm run` executes the script in a
 * shell with the package's and its ancestors' `node_modules/.bin` on PATH, so any
 * script a package can run by itself runs here too; `scan` only registers packages
 * that have one.
 *
 * @param name - Package name.
 * @param pkgDir - Package root directory.
 * @returns Promise that resolves on success, rejects on failure.
 */
function buildOne(name, pkgDir) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'build', '--silent'], {
      cwd: pkgDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => {
      try {
        recordBuildOutcome(pkgDir, code === 0)
      } catch (error) {
        reject(new Error(`${name}: could not record its build outcome`, { cause: error }))
        return
      }
      if (code === 0) {
        resolve()
      } else {
        const output = [stdout, stderr].filter(Boolean).join('\n')
        reject(new Error(`${name} failed:\n${output}`))
      }
    })
  })
}

/** Standard TS6 build mode amortizes compiler startup; never reuse incremental state. */
let batchCompiler
/** Read a same-compiler plan, retaining ordinary builds for unknown inputs. */
function tscPlan(pkgDir) {
  try {
    const root = process.cwd()
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    if (manifest.scripts?.build !== 'tsc') return null
    // A package/intermediate shadow bin may select another compiler via npx.
    for (let dir = resolve(pkgDir); dir !== root; dir = dirname(dir)) {
      if (existsSync(join(dir, 'node_modules/.bin/tsc'))) return null
      if (dirname(dir) === dir) return null
    }
    if (!batchCompiler) {
      const file = fileURLToPath(import.meta.resolve('typescript/package.json'))
      const compiler = JSON.parse(readFileSync(file, 'utf8'))
      if (compiler.version !== '6.0.3') return null
      const bin = realpathSync(join(dirname(file), compiler.bin.tsc))
      if (realpathSync(join(root, 'node_modules/.bin/tsc')) !== bin) return null
      batchCompiler = { ts: typescript, bin }
    }
    const { ts, bin } = batchCompiler
    const config = resolve(pkgDir, 'tsconfig.json')
    const parsed = ts.getParsedCommandLineOfConfigFile(
      config,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic() {},
      },
    )
    if (
      !parsed ||
      parsed.errors.length ||
      parsed.projectReferences?.length ||
      parsed.options.incremental ||
      parsed.options.composite ||
      parsed.options.tsBuildInfoFile
    )
      return null
    // Build mode writes this auxiliary file even with incremental=false. Only
    // newly-owned, package-local metadata may be removed after the compiler.
    const info = ts.getTsBuildInfoEmitOutputFilePath({ ...parsed.options, incremental: true })
    const rel = relative(resolve(pkgDir), info)
    if (rel.startsWith('..') || lstatSync(info, { throwIfNoEntry: false })) return null
    return { config, info, bin }
  } catch (_error) {
    // Unknown compiler/config retains the original per-package command.
    return null
  }
}

/** Run forced compiler emission and remove only newly-owned auxiliary state. */
function buildTscBatch(names, plans) {
  return new Promise((resolveBatch, reject) => {
    const child = spawn(
      process.execPath,
      [plans[0].bin, '-b', '--force', '--incremental', 'false', ...plans.map((p) => p.config)],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
    )
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      try {
        for (const plan of plans) rmSync(plan.info, { force: true })
        // One compiler run for the group: a failure is recorded on every package in it.
        for (const name of names) recordBuildOutcome(packages.get(name).path, code === 0)
        if (code === 0) resolveBatch()
        else reject(new Error(names.join(', ') + ' failed:\n' + output))
      } catch (error) {
        reject(error)
      }
    })
  })
}

/** Keep the existing level order/worker bound and original one-package/ngc path. */
function levelTasks(names) {
  if (names.length === 1) return [() => buildOne(names[0], packages.get(names[0]).path)]
  const tasks = []
  let pending = [],
    plans = []
  const flush = () => {
    if (!pending.length) return
    const group = pending,
      info = plans
    tasks.push(
      group.length === 1
        ? () => buildOne(group[0], packages.get(group[0]).path)
        : () => buildTscBatch(group, info),
    )
    pending = []
    plans = []
  }
  for (const name of names) {
    const plan = tscPlan(packages.get(name).path)
    if (!plan) tasks.push(() => buildOne(name, packages.get(name).path))
    else {
      pending.push(name)
      plans.push(plan)
      if (pending.length === 8) flush()
    }
  }
  flush()
  return tasks
}

/**
 * Group packages into strongly connected components (Tarjan).
 *
 * @param names - Every package name.
 * @param edgesOf - The package names one package builds after.
 * @returns Package name → component id; a cycle's members share one id.
 */
function components(names, edgesOf) {
  let next = 0
  let count = 0
  const index = new Map()
  const low = new Map()
  const stack = []
  const onStack = new Set()
  const component = new Map()
  const visit = (name) => {
    index.set(name, next)
    low.set(name, next)
    next++
    stack.push(name)
    onStack.add(name)
    for (const dep of edgesOf(name)) {
      if (!index.has(dep)) {
        visit(dep)
        low.set(name, Math.min(low.get(name), low.get(dep)))
      } else if (onStack.has(dep)) low.set(name, Math.min(low.get(name), index.get(dep)))
    }
    if (low.get(name) !== index.get(name)) return
    let member
    do {
      member = stack.pop()
      onStack.delete(member)
      component.set(member, count)
    } while (member !== name)
    count++
  }
  for (const name of names) if (!index.has(name)) visit(name)
  return component
}

/**
 * Build-time imports through optional peers and devDependencies. Only inspect
 * cyclic candidates: an acyclic declared edge is already kept, and a peer used
 * only by tests must remain removable so a real source dependency can build.
 *
 * @param directory - The package directory.
 * @param candidates - Optional peer and dev dependency names in this cycle.
 * @returns The candidates that the compiled source imports.
 */
function sourceEdges(directory, candidates) {
  if (!candidates.size) return []
  const imported = new Set()
  for (const file of globSync('src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,vue,svelte}', {
    cwd: directory,
    exclude: ['**/__tests__/**', '**/node_modules/**', '**/*.test.*', '**/*.spec.*'],
  })) {
    const contents = readFileSync(join(directory, file), 'utf8')
    for (const { fileName } of typescript.preProcessFile(contents, true, true).importedFiles) {
      const name = fileName.split('/').slice(0, 2).join('/')
      if (candidates.has(name)) imported.add(name)
    }
    if (imported.size === candidates.size) break
  }
  return [...imported]
}

/**
 * Assign each package its build level: a package builds after every `@molecule/*`
 * package it declares in dependencies, peerDependencies or devDependencies (a
 * devDependency can carry types its source imports).
 *
 * A dependency cycle has no order. The visited-set depth walk this replaces cut
 * a cycle wherever its walk started, so a consumer could land on a LOWER level
 * than the package it imports: on 2026-11-18 app-bonds-default-react (level 8)
 * compiled before app-routing-react-router (level 9) through router → query-react
 * → react → bonds-default-react, and every clean build failed with TS2307. Two of
 * those edges were test-only devDependencies; builds exclude `src/**\/__tests__/**`.
 * Inside a cycle only devDependency and optional-peer edges unused by source are dropped (a binding
 * declares its routing bonds as optional peers to refuse an old one at install, and
 * each bond peers back on it). A cycle through dependencies, required peers or
 * source imports is an error that names it.
 *
 * @param graph - Package name → its directory and declared dependency edges.
 * @returns Package name → level; level 0 builds first.
 */
function buildLevels(graph) {
  const declared = (name) => graph.get(name).deps.filter((d) => d !== name && graph.has(d))
  const first = components(graph.keys(), declared)
  const kept = new Map()
  for (const name of graph.keys()) {
    const { path: directory, hardDeps } = graph.get(name)
    const hard = new Set(hardDeps)
    const candidates = new Set(
      declared(name).filter((dep) => first.get(dep) === first.get(name) && !hard.has(dep)),
    )
    for (const dep of sourceEdges(directory, candidates)) hard.add(dep)
    kept.set(
      name,
      declared(name).filter((d) => first.get(d) !== first.get(name) || hard.has(d)),
    )
  }
  const second = components(graph.keys(), (name) => kept.get(name))
  const members = new Map()
  for (const [name, id] of second) members.set(id, [...(members.get(id) ?? []), name])
  for (const group of members.values()) {
    if (group.length < 2) continue
    const inGroup = new Set(group)
    const path = [group[0]]
    while (path.indexOf(path.at(-1)) === path.length - 1)
      path.push(kept.get(path.at(-1)).find((d) => inGroup.has(d)))
    throw new Error(
      `dependency cycle through dependencies/peerDependencies or source imports, so no build order exists: ${path
        .slice(path.indexOf(path.at(-1)))
        .join(' -> ')}`,
    )
  }
  const level = new Map()
  const levelOf = (name) => {
    if (level.has(name)) return level.get(name)
    const deps = kept.get(name)
    const value = deps.length ? 1 + Math.max(...deps.map(levelOf)) : 0
    level.set(name, value)
    return value
  }
  for (const name of graph.keys()) levelOf(name)
  return level
}

/**
 * Run an array of async task factories with a concurrency limit.
 *
 * @param tasks - Array of zero-arg functions that return promises.
 * @param limit - Max concurrent tasks.
 * @returns Promise that resolves when all tasks complete.
 */
async function runWithConcurrency(tasks, limit) {
  const results = []
  let index = 0
  let firstError = null

  /** Process tasks from the shared queue. */
  async function worker() {
    while (index < tasks.length && !firstError) {
      const i = index++
      try {
        results[i] = await tasks[i]()
      } catch (err) {
        firstError = err
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()))
  if (firstError) throw firstError
  return results
}

scan('packages', 0)

// --only=@molecule/a,@molecule/b — build just these and their internal deps.
//
// Consumers (mlcl, molecule-dev) need types for a subset — ~172 of 915 — and
// were building it with a shell loop of `npm run build -w <pkg>`, one package
// per npm process, strictly sequentially. That is correct but slow twice over:
// it pays npm's startup for every package AND forgoes the level-parallelism
// this script already computes. The loop existed because `npm -w a -w b` does
// not sequence by dependency; that is a reason not to use npm's workspace
// flags, not a reason to give up parallelism.
//
// Deps are closed over transitively: asking for a package always builds what it
// needs first, so a caller can name only what it imports.
const onlyArg = process.argv.find((a) => a.startsWith('--only='))
if (onlyArg) {
  const requested = onlyArg
    .slice('--only='.length)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const missing = requested.filter((n) => !packages.has(n))
  if (missing.length > 0) {
    // Loud: a typo'd or renamed package silently building nothing would surface
    // much later as a confusing "cannot find module" in the consumer.
    console.error(`--only names ${missing.length} unknown package(s): ${missing.join(', ')}`)
    process.exit(1)
  }
  const keep = new Set()
  const visit = (name) => {
    if (keep.has(name)) return
    keep.add(name)
    for (const dep of packages.get(name)?.deps ?? []) {
      if (packages.has(dep)) visit(dep)
    }
  }
  for (const name of requested) visit(name)
  for (const name of [...packages.keys()]) {
    if (!keep.has(name)) packages.delete(name)
  }
  console.log(`--only: ${requested.length} requested -> ${packages.size} with internal deps\n`)
}

let depths
try {
  depths = buildLevels(packages)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
// --print-levels: the level assignment as JSON, without building anything.
if (process.argv.includes('--print-levels')) {
  console.log(JSON.stringify(Object.fromEntries([...depths].sort(([a], [b]) => (a < b ? -1 : 1)))))
  process.exit(0)
}
const levels = new Map()
for (const name of packages.keys()) {
  const depth = depths.get(name)
  if (!levels.has(depth)) levels.set(depth, [])
  levels.get(depth).push(name)
}

const sortedDepths = [...levels.keys()].sort((a, b) => a - b)
const totalPackages = packages.size
let skipped = 0

console.log(`Building ${totalPackages} packages in ${sortedDepths.length} levels...\n`)

for (const depth of sortedDepths) {
  const names = levels.get(depth)
  const toBuild = []
  const toSkip = []

  for (const name of names) {
    const info = packages.get(name)
    const dependencyDirs = info.deps
      .map((dependency) => packages.get(dependency)?.path)
      .filter(Boolean)
    if (isUpToDate(info.path, !readsOnlyOwnSource(info.buildScript), dependencyDirs)) {
      toSkip.push(name)
    } else {
      toBuild.push(name)
    }
  }

  skipped += toSkip.length
  const skipMsg = toSkip.length > 0 ? ` (${toSkip.length} up-to-date)` : ''
  console.log(`Level ${depth}: ${toBuild.length} to build, ${names.length} total${skipMsg}`)

  if (toBuild.length === 0) continue

  try {
    await runWithConcurrency(levelTasks(toBuild), MAX_CONCURRENCY)
  } catch (err) {
    console.error(`\n${err.message}`)
    process.exit(1)
  }
}

const built = totalPackages - skipped
console.log(`\nDone. ${built} built, ${skipped} skipped (up-to-date). ${totalPackages} total.`)
