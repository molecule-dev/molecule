import { log } from 'node:console'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

import ts from 'typescript'

import { isMainModule } from './lib/is-main.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const api = join(root, 'packages/api')
const output = join(api, 'runtime-matrix.json')
const builtins = new Set(builtinModules)
const native = new Set([
  '@duckdb/node-api',
  '@img/sharp-linux-x64',
  '@node-rs/bcrypt',
  'bcrypt',
  'better-sqlite3',
  'canvas',
  'duckdb',
  'onnxruntime-node',
  'oracledb',
  'pg-native',
  'sharp',
  'sqlite3',
])
const express = new Set(['body-parser', 'cookie-parser', 'express', 'express-rate-limit', 'multer'])
const bindings = new Map([
  ['@molecule/api-database-d1', 'D1 database binding'],
  ['@molecule/api-scheduler-cloudflare', 'Workers scheduled-event handler'],
])
const unavailable = new Set(['child_process', 'cluster', 'inspector', 'repl', 'worker_threads'])
const runtimes = ['node', 'bun', 'cloudflare-workers', 'deno']
const order = ['portable-candidate', 'needs-validation', 'requires-node-compat', 'unsupported']
const sort = (items) => [...items].sort()

/** Lists files recursively, pruning directories the audit skips. */
function filesUnder(dir, skip) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (skip(entry.name)) return []
    return entry.isDirectory() ? filesUnder(path, skip) : [path]
  })
}

/** Gets the npm package name from a bare specifier, including scoped names. */
function packageName(specifier) {
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')
}

/** Checks whether an import or export will be erased by TypeScript. */
function isTypeOnly(node) {
  if (node.isTypeOnly) return true
  const clause = node.importClause
  if (clause?.isTypeOnly) return true
  const named = clause?.namedBindings ?? node.exportClause
  return Boolean(
    !clause?.name && named?.elements?.length && named.elements.every((item) => item.isTypeOnly),
  )
}

/** Records executable runtime markers and type-only references from an API source file. */
function inspectSource(file, evidence) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  /** Classifies one module reference by runtime family. */
  const record = (specifier, typeOnly = false) => {
    const name = packageName(specifier)
    const builtin = specifier.startsWith('node:') || builtins.has(specifier)
    if (builtin) {
      evidence[typeOnly ? 'nodeTypes' : 'nodeImports'].add(specifier.replace(/^node:/, ''))
    } else if (specifier.startsWith('bun:') || specifier.startsWith('cloudflare:')) {
      if (!typeOnly) evidence.platformImports.add(specifier)
    } else if (express.has(name)) {
      evidence[typeOnly ? 'expressTypes' : 'expressImports'].add(name)
    } else if (!typeOnly && native.has(name)) {
      evidence.nativeAddons.add(name)
    } else if (!typeOnly && name.startsWith('@molecule/api-')) {
      evidence.moleculeImports.add(specifier)
    } else if (!typeOnly && !/^[.#/]/.test(specifier)) {
      evidence.externalImports.add(name)
    }
  }

  /** Inspects module specifiers and global member accesses in the syntax tree. */
  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text, isTypeOnly(node))
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg)) record(arg.text)
      else evidence.dynamicImports.add(relative(root, file).replaceAll('\\', '/'))
    }
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      ['process', 'Buffer', 'Bun', 'Deno'].includes(node.expression.text)
    ) {
      evidence.globals.add(node.expression.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}

/** Resolves a `package.json` export target string (e.g. `./dist/router.js`) to matching `src/` files. */
function exportTargetToSources(dir, target, sourceSet) {
  if (typeof target !== 'string') return []
  const normalized = target.replace(/^\.\//, '')
  if (!normalized.startsWith('dist/')) return []
  const stem = `src/${normalized.slice('dist/'.length)}`.replace(/\.(?:[cm]?js|d\.[cm]?ts)$/, '')
  const candidates = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'].map(
    (ext) => `${stem}${ext}`,
  )
  return candidates.map((rel) => join(dir, rel)).filter((abs) => sourceSet.has(abs))
}

/** Collects all runtime relative import/re-export targets referenced by a source file. */
function relativeRuntimeTargets(file, sourceSet) {
  const tree = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const baseDir = dirname(file)
  const targets = new Set()
  const addSpecifier = (specifier) => {
    if (!specifier.startsWith('.')) return
    const raw = resolve(baseDir, specifier)
    const stem = raw.replace(/\.(?:[cm]?js|[cm]?tsx?)$/, '')
    for (const candidate of [
      raw,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.cts`,
      `${stem}.js`,
      `${stem}.mjs`,
      `${stem}.cjs`,
      join(raw, 'index.ts'),
      join(raw, 'index.tsx'),
      join(raw, 'index.js'),
    ]) {
      if (sourceSet.has(candidate)) targets.add(candidate)
    }
  }
  /** Inspects runtime relative imports and re-exports in the syntax tree. */
  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !isTypeOnly(node)
    ) {
      addSpecifier(node.moduleSpecifier.text)
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0]
      if (arg && ts.isStringLiteralLike(arg)) addSpecifier(arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return targets
}

/** Finds all source files declared as the target of `package.json` `exports['./express']`. */
function declaredExpressSubpathFiles(dir, manifest, sources) {
  const expressExport = manifest.exports?.['./express']
  if (!expressExport) return new Set()
  const sourceSet = new Set(sources)
  const expressTargets =
    typeof expressExport === 'string'
      ? [expressExport]
      : [expressExport.import, expressExport.default, expressExport.require].filter(Boolean)
  return new Set(expressTargets.flatMap((target) => exportTargetToSources(dir, target, sourceSet)))
}

/**
 * Finds the subset of declared `./express` subpath adapter source files that are NOT
 * exported by `.` and NOT runtime-imported or re-exported by any other non-scaffold source
 * file in the package.
 */
function isolatedExpressSubpathFiles(dir, manifest, sources, scaffoldSet, declaredExpressFiles) {
  if (declaredExpressFiles.size === 0) return new Set()
  const sourceSet = new Set(sources)
  const candidates = new Set(declaredExpressFiles)

  // Never exclude a file from root evidence if the root `.` export also points to it directly.
  const rootExport = manifest.exports?.['.']
  const rootTargets =
    typeof rootExport === 'string'
      ? [rootExport]
      : [rootExport?.import, rootExport?.default, rootExport?.require, manifest.main].filter(
          Boolean,
        )
  for (const rootFile of rootTargets.flatMap((target) =>
    exportTargetToSources(dir, target, sourceSet),
  )) {
    candidates.delete(rootFile)
  }
  if (candidates.size === 0) return new Set()

  // Exclude candidates from root evidence only when no other non-scaffold source file runtime-imports them.
  for (const source of sources) {
    if (scaffoldSet.has(source) || candidates.has(source)) continue
    for (const target of relativeRuntimeTargets(source, sourceSet)) {
      candidates.delete(target)
    }
  }
  return candidates
}

/** Creates an empty mutable evidence collector. */
function emptyEvidence() {
  return Object.fromEntries(
    [
      'nodeImports',
      'nodeTypes',
      'expressImports',
      'expressTypes',
      'nativeAddons',
      'platformImports',
      'globals',
      'moleculeImports',
      'externalImports',
      'dynamicImports',
      'scaffoldFiles',
      'expressSubpathFiles',
    ].map((key) => [key, new Set()]),
  )
}

/** Converts a mutable evidence collector into a sorted, sparse plain object. */
function finalizeEvidence(evidence) {
  return Object.fromEntries(
    Object.entries(evidence)
      .filter(([, values]) => values.size)
      .map(([key, values]) => [key, sort(values)]),
  )
}

/** Collects audit evidence for one API package, including isolated `./express` subpaths. */
export function scan(file) {
  const absFile = resolve(file)
  const manifest = JSON.parse(readFileSync(absFile, 'utf8'))
  const evidence = emptyEvidence()
  const dir = dirname(absFile)
  const skip = (name) =>
    ['__tests__', '__mocks__', '__fixtures__', 'dist', 'node_modules'].includes(name)
  const sources = filesUnder(dir, skip).filter(
    (source) =>
      /[/\\]src[/\\].+\.[cm]?[jt]sx?$/.test(source) &&
      !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(source),
  )
  const sourceSet = new Set(sources)
  const scaffoldSet = new Set(
    sources.filter(
      (source) =>
        relative(dir, source) === 'src/scaffold-router.ts' &&
        manifest.files?.includes('src/scaffold-router.ts') &&
        !Object.keys(manifest.exports ?? {}).some((key) => key.includes('scaffold-router')),
    ),
  )
  const declaredExpressFiles = declaredExpressSubpathFiles(dir, manifest, sources)
  const expressAdapters = isolatedExpressSubpathFiles(
    dir,
    manifest,
    sources,
    scaffoldSet,
    declaredExpressFiles,
  )
  const expressSubpathEvidence = declaredExpressFiles.size > 0 ? emptyEvidence() : null
  let expressImportsLocalRoot = false

  for (const source of sources) {
    if (scaffoldSet.has(source)) {
      // This editable source is copied exclusively by Express scaffolds.
      evidence.scaffoldFiles.add('src/scaffold-router.ts')
    } else if (expressAdapters.has(source)) {
      // Dedicated `./express` adapter not loaded by the package's root entry point.
      evidence.expressSubpathFiles.add(relative(dir, source).replaceAll('\\', '/'))
      inspectSource(source, expressSubpathEvidence)
      for (const localTarget of relativeRuntimeTargets(source, sourceSet)) {
        if (!declaredExpressFiles.has(localTarget) && !scaffoldSet.has(localTarget)) {
          expressImportsLocalRoot = true
        }
      }
    } else {
      inspectSource(source, evidence)
      // Still classify declared `./express` subpaths independently even when root re-exports them,
      // so consumers importing `<pkg>/express` always inherit the subpath's runtime restrictions.
      if (declaredExpressFiles.has(source)) {
        inspectSource(source, expressSubpathEvidence)
        for (const localTarget of relativeRuntimeTargets(source, sourceSet)) {
          if (!declaredExpressFiles.has(localTarget) && !scaffoldSet.has(localTarget)) {
            expressImportsLocalRoot = true
          }
        }
      }
    }
  }

  const dependencies = {
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  }
  const nativeDependencies = sort(Object.keys(dependencies).filter((name) => native.has(name)))
  const externalDependencies = sort(
    Object.keys(dependencies).filter(
      (name) =>
        !name.startsWith('@molecule/') &&
        !evidence.externalImports.has(name) &&
        !evidence.expressImports.has(name) &&
        !evidence.nativeAddons.has(name) &&
        !native.has(name),
    ),
  )
  const entry = {
    path: relative(root, dir).replaceAll('\\', '/'),
    runtimes: {},
    evidence: finalizeEvidence(evidence),
  }
  if (nativeDependencies.length) entry.evidence.nativeDependencies = nativeDependencies
  if (externalDependencies.length) entry.evidence.otherDeclaredDependencies = externalDependencies
  if (bindings.has(manifest.name)) entry.evidence.workersIntegration = bindings.get(manifest.name)
  if (expressSubpathEvidence) {
    const subEvidence = finalizeEvidence(expressSubpathEvidence)
    if (expressImportsLocalRoot) {
      subEvidence.moleculeImports = sort(
        new Set([...(subEvidence.moleculeImports ?? []), manifest.name]),
      )
    }
    entry.subpaths = {
      './express': {
        runtimes: {},
        evidence: subEvidence,
      },
    }
  }
  return [manifest.name, entry]
}

/** Classifies a package for the runtime based on its direct evidence. */
export function classify(name, entry, runtime) {
  const {
    nodeImports = [],
    expressImports = [],
    nativeAddons = [],
    nativeDependencies = [],
    platformImports = [],
    globals = [],
    externalImports = [],
    dynamicImports = [],
  } = entry.evidence
  const worker = runtime === 'cloudflare-workers'
  if (globals.includes('Bun') || platformImports.some((item) => item.startsWith('bun:'))) {
    if (runtime !== 'bun') return 'unsupported'
  }
  if (globals.includes('Deno') && runtime !== 'deno') return 'unsupported'
  if (platformImports.some((item) => item.startsWith('cloudflare:')) && !worker)
    return 'unsupported'
  if (
    worker &&
    (nativeAddons.length ||
      expressImports.length ||
      nodeImports.some((item) => unavailable.has(item)))
  ) {
    return 'unsupported'
  }
  if (worker && (nodeImports.length || globals.includes('process') || globals.includes('Buffer'))) {
    return 'requires-node-compat'
  }
  if (
    externalImports.length ||
    dynamicImports.length ||
    nativeAddons.length ||
    nativeDependencies.length ||
    expressImports.length ||
    (runtime !== 'node' && nodeImports.length) ||
    bindings.has(name)
  ) {
    return 'needs-validation'
  }
  return 'portable-candidate'
}

/** Resolves a package or subpath import specifier to its classified runtime status map. */
function lookupRuntimes(packages, specifier) {
  if (packages.has(specifier)) return packages.get(specifier).runtimes
  const pkg = packageName(specifier)
  if (pkg === specifier || !packages.has(pkg)) return null
  const subpath = `./${specifier.slice(pkg.length + 1)}`
  return packages.get(pkg).subpaths?.[subpath]?.runtimes ?? null
}

/**
 * Classifies every package and declared subpath surface and propagates dependency
 * restrictions across both bare package imports and classified subpath imports.
 */
export function classifyAndPropagate(packages) {
  for (const [name, entry] of packages) {
    for (const runtime of runtimes) entry.runtimes[runtime] = classify(name, entry, runtime)
    for (const [subpath, subEntry] of Object.entries(entry.subpaths ?? {})) {
      const surfaceName = `${name}/${subpath.slice(2)}`
      for (const runtime of runtimes) {
        subEntry.runtimes[runtime] = classify(surfaceName, subEntry, runtime)
      }
    }
  }

  const surfaces = []
  for (const entry of packages.values()) {
    surfaces.push(entry)
    for (const subEntry of Object.values(entry.subpaths ?? {})) surfaces.push(subEntry)
  }

  // Propagate dependency restrictions across bare package imports and classified subpaths
  // (such as `@molecule/api-resource-article/express`). Unclassified subpaths keep their
  // existing isolation so a portable subpath on a native-addon package is not over-restricted.
  let changed
  do {
    changed = false
    for (const surface of surfaces) {
      for (const dependency of surface.evidence.moleculeImports ?? []) {
        const depRuntimes = lookupRuntimes(packages, dependency)
        if (!depRuntimes) continue
        for (const runtime of runtimes) {
          const status = depRuntimes[runtime]
          if (order.indexOf(status) <= order.indexOf(surface.runtimes[runtime])) continue
          surface.runtimes[runtime] = status
          changed = true
        }
      }
    }
  } while (changed)
}

if (isMainModule(import.meta.url)) {
  const packages = new Map()
  const manifests = filesUnder(api, (name) =>
    ['node_modules', 'dist', 'src', 'test', 'fixtures', '__fixtures__'].includes(name),
  ).filter((file) => file.endsWith('/package.json'))

  for (const file of sort(manifests)) {
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (!manifest.name?.startsWith('@molecule/api-')) continue
    if (packages.has(manifest.name)) throw new Error(`Duplicate API package: ${manifest.name}`)
    packages.set(...scan(file))
  }

  classifyAndPropagate(packages)

  const matrix = {
    schemaVersion: 1,
    runtimes,
    packages: Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b, 'en'))),
  }
  const expected = JSON.stringify(matrix, null, 2) + '\n'
  if (process.argv[2] === '--write' && process.argv.length === 3) {
    writeFileSync(output, expected)
  } else if (process.argv.length !== 2) {
    throw new Error('Usage: node scripts/check-api-runtime-matrix.mjs [--write]')
  } else if (readFileSync(output, 'utf8') !== expected) {
    throw new Error(
      'API runtime matrix is stale. Review the changes, then regenerate with npm run check:api-runtime-matrix -- --write.',
    )
  }
  log(`Classified ${packages.size} API packages on ${runtimes.length} runtimes.`)
}
