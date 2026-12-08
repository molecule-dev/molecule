import { log } from 'node:console'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

import ts from 'typescript'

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

/** Collects audit evidence for one API package. */
function scan(file) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const evidence = Object.fromEntries(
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
    ].map((key) => [key, new Set()]),
  )
  const dir = dirname(file)
  const skip = (name) =>
    ['__tests__', '__mocks__', '__fixtures__', 'dist', 'node_modules'].includes(name)
  for (const source of filesUnder(dir, skip)) {
    if (
      /[/\\]src[/\\].+\.[cm]?[jt]sx?$/.test(source) &&
      !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(source)
    ) {
      if (
        relative(dir, source) === 'src/scaffold-router.ts' &&
        manifest.files?.includes('src/scaffold-router.ts') &&
        !Object.keys(manifest.exports ?? {}).some((key) => key.includes('scaffold-router'))
      ) {
        // This editable source is copied exclusively by Express scaffolds.
        evidence.scaffoldFiles.add('src/scaffold-router.ts')
      } else {
        inspectSource(source, evidence)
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
    evidence: Object.fromEntries(
      Object.entries(evidence)
        .filter(([, values]) => values.size)
        .map(([key, values]) => [key, sort(values)]),
    ),
  }
  if (nativeDependencies.length) entry.evidence.nativeDependencies = nativeDependencies
  if (externalDependencies.length) entry.evidence.otherDeclaredDependencies = externalDependencies
  if (bindings.has(manifest.name)) entry.evidence.workersIntegration = bindings.get(manifest.name)
  return [manifest.name, entry]
}

/** Classifies a package for the runtime based on its direct evidence. */
function classify(name, entry, runtime) {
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

for (const [name, entry] of packages) {
  for (const runtime of runtimes) entry.runtimes[runtime] = classify(name, entry, runtime)
}

// Propagate dependency restrictions for bare imports. A subpath can export a
// portable module even when the package's main entry depends on native addons.
let changed
do {
  changed = false
  for (const entry of packages.values()) {
    for (const dependency of entry.evidence.moleculeImports ?? []) {
      if (!packages.has(dependency)) continue
      for (const runtime of runtimes) {
        const status = packages.get(dependency).runtimes[runtime]
        if (order.indexOf(status) <= order.indexOf(entry.runtimes[runtime])) continue
        entry.runtimes[runtime] = status
        changed = true
      }
    }
  }
} while (changed)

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
