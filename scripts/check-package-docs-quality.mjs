#!/usr/bin/env node
/* global console, process */
/**
 * Fleet-wide package documentation quality CI gate.
 *
 * Enforces five invariants on every non-locale package's `src/index.ts`:
 * 1. Module-level `@example` coverage inside the top-level `@module` JSDoc
 *    (rejects method-level `@example` masquerading as module usage, empty
 *    `@example` tags, comment-only executable blocks, unsupported code fence
 *    dialects, and unclosed code fences).
 * 2. Standalone syntax parsing on ALL TS, TSX, JS, and JSX `@example` fences
 *    (via `ts.createSourceFile` in each declared dialect) plus verification
 *    that self-package imports (`from '@molecule/<this-pkg>'` or its subpaths)
 *    reference symbols actually exported by the package.
 * 3. First `@example` size cap (`<= 900` chars) with a shrink-only ratcheted
 *    allowlist (`scripts/doc-quickstart-size-allowlist.json`) that forbids
 *    growth and rejects entries already `<= 900` chars.
 * 4. Zero em-dashes in module summaries, `@example`, and `@remarks` blocks
 *    (with a shrink-only legacy baseline `scripts/doc-emdash-allowlist.json`).
 * 5. Monotonic allowlist ratchet against a git base revision (`--base <ref>`,
 *    auto-detecting `origin/main` or `HEAD` when git metadata is available) so
 *    allowlist entries can never grow in cap or re-enter after remediation.
 *
 * Fails closed (exit 1) if zero files are checked.
 *
 * Usage:
 *   node scripts/check-package-docs-quality.mjs
 *   node scripts/check-package-docs-quality.mjs --check
 *   node scripts/check-package-docs-quality.mjs --check --base=HEAD
 *   node scripts/check-package-docs-quality.mjs --check --base=ci
 *   node scripts/check-package-docs-quality.mjs --check <files-or-package-dirs...>
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/** Default character cap for each package's first module `@example`. */
export const DEFAULT_MAX_EXAMPLE_CHARS = 900

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.svelte-kit',
  '.turbo',
  'coverage',
  '__tests__',
])

const SCRIPT_KINDS = {
  ts: { kind: ts.ScriptKind.TS, ext: 'ts' },
  typescript: { kind: ts.ScriptKind.TS, ext: 'ts' },
  tsx: { kind: ts.ScriptKind.TSX, ext: 'tsx' },
  js: { kind: ts.ScriptKind.JS, ext: 'js' },
  javascript: { kind: ts.ScriptKind.JS, ext: 'js' },
  jsx: { kind: ts.ScriptKind.JSX, ext: 'jsx' },
}

const SUPPORTED_NON_TS_LANGS = new Set([
  'svelte',
  'vue',
  'html',
  'css',
  'bash',
  'sh',
  'shell',
  'json',
  'sql',
  'yaml',
  'yml',
  'markdown',
  'md',
  'text',
  'txt',
  'graphql',
  'http',
  'toml',
  'xml',
  'diff',
  'env',
  'prisma',
])

const COMMENT_CHECKED_NON_TS_LANGS = new Set([
  'svelte',
  'vue',
  'html',
  'css',
  'bash',
  'sh',
  'shell',
])
const INITIAL_PUSH_ZERO_SHA = '0000000000000000000000000000000000000000'

/**
 * Normalizes path separators to forward slashes.
 *
 * @param value - File path.
 * @returns Posix-normalized path.
 */
function toPosix(value) {
  return value.split('\\').join('/')
}

/**
 * Checks whether a package directory is a locale package.
 *
 * @param pkgRel - Package path relative to repo root.
 * @param pkgName - Package name from package.json.
 * @returns True if this is a locale package.
 */
export function isLocalePackage(pkgRel, pkgName = '') {
  return (
    /^packages\/(api|app)\/locales\//.test(pkgRel) || /^@molecule\/(api|app)-locales-/.test(pkgName)
  )
}

/**
 * Walks `packages/` and discovers all non-locale package directories.
 *
 * @param rootDir - Repository root directory.
 * @returns Sorted list of `{ pkgRel, pkgName, indexRel, missingIndex }` descriptors.
 */
export function discoverNonLocalePackages(rootDir) {
  const packagesRoot = join(rootDir, 'packages')
  if (!existsSync(packagesRoot)) return []

  const results = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      const fullPath = join(dir, entry.name)
      const manifestPath = join(fullPath, 'package.json')
      if (existsSync(manifestPath)) {
        const pkgRel = toPosix(relative(rootDir, fullPath))
        let pkgJson = {}
        try {
          pkgJson = JSON.parse(readFileSync(manifestPath, 'utf8'))
        } catch (_error) {
          // Malformed manifests fall back to an empty object for discovery.
        }
        const pkgName = typeof pkgJson.name === 'string' ? pkgJson.name : ''
        if (isLocalePackage(pkgRel, pkgName)) {
          continue
        }
        const indexRel = `${pkgRel}/src/index.ts`
        const hasIndex = existsSync(join(rootDir, indexRel))
        if (!hasIndex && pkgJson.private === true) continue
        results.push({ pkgRel, pkgName, indexRel, missingIndex: !hasIndex })
      } else {
        walk(fullPath)
      }
    }
  }
  walk(packagesRoot)
  results.sort((a, b) => a.pkgRel.localeCompare(b.pkgRel))
  return results
}

/**
 * Resolves explicit CLI path arguments (package dirs or `src/index.ts` files) into descriptors.
 *
 * @param rootDir - Repository root directory.
 * @param inputs - File or directory paths.
 * @returns Deduplicated list of `{ pkgRel, pkgName, indexRel, missingIndex }` descriptors.
 */
export function resolveTargetPackages(rootDir, inputs) {
  const byPkg = new Map()
  for (const raw of inputs) {
    const abs = resolve(rootDir, raw)
    if (!existsSync(abs)) continue
    let pkgDir = null
    const stat = statSync(abs)
    if (stat.isDirectory()) {
      if (existsSync(join(abs, 'package.json'))) pkgDir = abs
    } else {
      const rel = toPosix(relative(rootDir, abs))
      const match = /^(packages\/.+)\/src\/index\.ts$/.exec(rel)
      if (match) pkgDir = join(rootDir, match[1])
    }
    if (!pkgDir) continue
    const pkgRel = toPosix(relative(rootDir, pkgDir))
    let pkgJson = {}
    try {
      pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    } catch (_error) {
      // Malformed manifests fall back to an empty object for target resolution.
    }
    const pkgName = typeof pkgJson.name === 'string' ? pkgJson.name : ''
    if (isLocalePackage(pkgRel, pkgName)) continue
    const indexRel = `${pkgRel}/src/index.ts`
    const hasIndex = existsSync(join(rootDir, indexRel))
    if (!hasIndex && pkgJson.private === true) continue
    byPkg.set(pkgRel, { pkgRel, pkgName, indexRel, missingIndex: !hasIndex })
  }
  return [...byPkg.values()].sort((a, b) => a.pkgRel.localeCompare(b.pkgRel))
}

/**
 * Extracts and parses the top-level `@module` JSDoc block from `src/index.ts`.
 *
 * Only leading `/** ... *\/` comments before the first statement (or EOF in a
 * comment-only file) carrying a top-level `@module` tag are accepted. A
 * method-level `@example` on an export declaration is never treated as module
 * documentation.
 *
 * @param text - File contents of `src/index.ts`.
 * @param fileName - File path for diagnostics.
 * @returns Parsed module JSDoc info, or null if no top-level `@module` JSDoc exists.
 */
export function extractModuleJsDoc(text, fileName = 'src/index.ts') {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const anchorPos =
    sourceFile.statements.length > 0 ? sourceFile.statements[0].pos : sourceFile.endOfFileToken.pos
  const leading = ts.getLeadingCommentRanges(text, anchorPos) ?? []

  for (const range of leading) {
    if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    const rawComment = text.slice(range.pos, range.end)
    if (!rawComment.startsWith('/**')) continue

    const commentStartLine = text.slice(0, range.pos).split('\n').length
    const contentLines = rawComment
      .replace(/^\/\*\*/, '')
      .replace(/\*\/$/, '')
      .split('\n')
      .map((line) =>
        line
          .replace(/^\s*\*\s?/, '')
          .split('*\\/')
          .join('*/'),
      )

    const tags = []
    let inFence = false
    for (let i = 0; i < contentLines.length; i++) {
      const trimmed = contentLines[i].trim()
      if (trimmed.startsWith('```')) {
        inFence = !inFence
        continue
      }
      if (!inFence && /^@[a-zA-Z]/.test(trimmed)) {
        tags.push({ line: i, tag: trimmed.split(/[\s({]/)[0] })
      }
    }

    const hasModuleTag = tags.some((entry) => entry.tag === '@module')
    if (!hasModuleTag) continue

    const nextTagAfter = (line) =>
      tags.find((entry) => entry.line > line)?.line ?? contentLines.length
    const firstTagLine = tags[0]?.line ?? contentLines.length
    const description = contentLines
      .slice(0, firstTagLine)
      .join('\n')
      .replace(/@module\s*$/, '')
      .trim()

    const examples = []
    const remarks = []
    for (const entry of tags) {
      if (entry.tag !== '@example' && entry.tag !== '@remarks') continue
      const prefixRe = entry.tag === '@example' ? /^@example\s*/ : /^@remarks\s*/
      const sameLineRest = contentLines[entry.line].trim().replace(prefixRe, '')
      const bodyLines = contentLines.slice(entry.line + 1, nextTagAfter(entry.line))
      const raw = (sameLineRest ? [sameLineRest, ...bodyLines] : bodyLines).join('\n').trim()
      const block = { raw, line: commentStartLine + entry.line }
      if (entry.tag === '@example') examples.push(block)
      else remarks.push(block)
    }

    return {
      description,
      examples,
      remarks,
      unclosedFence: inFence,
      commentStartLine,
    }
  }

  return null
}

/**
 * Extracts all code fences (or unfenced code) from one `@example` tag body.
 *
 * @param raw - Trimmed text of the `@example` block.
 * @returns Non-empty array of parsed fence descriptors.
 */
export function parseExampleFences(raw) {
  if (!raw || raw.trim().length === 0) {
    return [{ empty: true, malformedFence: false, lang: 'ts', code: '' }]
  }

  const lines = raw.split('\n')
  const fences = []
  let sawFence = false
  let i = 0

  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      sawFence = true
      const openLine = lines[i].trim()
      const langMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(openLine)
      if (!langMatch) {
        fences.push({ empty: false, malformedFence: true, lang: '', code: '' })
        break
      }

      let closeIdx = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*```\s*$/.test(lines[j])) {
          closeIdx = j
          break
        }
      }
      if (closeIdx === -1) {
        fences.push({
          empty: false,
          malformedFence: true,
          lang: langMatch[1].toLowerCase(),
          code: '',
        })
        break
      }

      const bodyLines = lines.slice(i + 1, closeIdx)
      const nonEmptyIndents = bodyLines
        .filter((line) => line.trim().length > 0)
        .map((line) => /^ */.exec(line)[0].length)
      const minIndent = nonEmptyIndents.length > 0 ? Math.min(...nonEmptyIndents) : 0
      const code = bodyLines
        .map((line) => line.slice(minIndent))
        .join('\n')
        .trim()
      const lang = (langMatch[1] || 'ts').toLowerCase()
      fences.push({ empty: code.length === 0, malformedFence: false, lang, code })
      i = closeIdx + 1
    } else {
      i += 1
    }
  }

  if (!sawFence) {
    const code = raw.trim()
    fences.push({ empty: code.length === 0, malformedFence: false, lang: 'ts', code })
  }

  return fences
}

/**
 * Parses the first fence inside an `@example` block into fence language and code body.
 *
 * @param raw - Trimmed text of the `@example` block.
 * @returns Parsed example descriptor.
 */
export function parseFirstExample(raw) {
  return parseExampleFences(raw)[0]
}

/**
 * Checks whether a fence language tag is a supported code dialect.
 *
 * @param lang - Lowercased fence language tag.
 * @returns True if recognized.
 */
export function isSupportedFenceLang(lang) {
  return Object.hasOwn(SCRIPT_KINDS, lang) || SUPPORTED_NON_TS_LANGS.has(lang)
}

/**
 * Checks whether a non-TS executable code snippet contains only comments and whitespace.
 *
 * @param lang - Lowercased fence language tag.
 * @param code - Trimmed code snippet.
 * @returns True when no executable code or markup exists outside comments.
 */
export function isCommentOnlyNonTsSnippet(lang, code) {
  if (!COMMENT_CHECKED_NON_TS_LANGS.has(lang)) return false
  if (lang === 'bash' || lang === 'sh' || lang === 'shell') {
    return code
      .split('\n')
      .map((line) => line.trim())
      .every((line) => line.length === 0 || line.startsWith('#'))
  }
  if (lang === 'css') {
    return code.replace(/\/\*[\s\S]*?\*\//g, '').trim().length === 0
  }
  // html, svelte, vue
  const withoutHtmlComments = code.replace(/<!--[\s\S]*?-->/g, '').trim()
  if (withoutHtmlComments.length === 0) return true
  if (lang === 'svelte' || lang === 'vue') {
    const nonScript = withoutHtmlComments.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').trim()
    if (nonScript.length > 0) return false
    const scriptMatches = [...withoutHtmlComments.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    if (scriptMatches.length === 0) return true
    return scriptMatches.every((match) => {
      const sf = ts.createSourceFile(
        'script.ts',
        match[1],
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      )
      return sf.statements.length === 0
    })
  }
  return false
}

/**
 * Parses a TS/TSX/JS/JSX code snippet with the TypeScript parser in its declared dialect.
 *
 * @param lang - Fence language tag.
 * @param code - Trimmed code snippet.
 * @returns First parse error message, or null when valid or non-TS/JS language.
 */
export function checkExampleSyntax(lang, code) {
  const entry = SCRIPT_KINDS[lang]
  if (!entry) return null
  const sf = ts.createSourceFile(
    `example.${entry.ext}`,
    code,
    ts.ScriptTarget.Latest,
    true,
    entry.kind,
  )
  const diag = sf.parseDiagnostics?.[0]
  if (!diag) return null
  const message = ts.flattenDiagnosticMessageText(diag.messageText, ' ')
  if (typeof diag.start === 'number') {
    const pos = sf.getLineAndCharacterOfPosition(diag.start)
    return `line ${pos.line + 1}, col ${pos.character + 1}: ${message}`
  }
  return message
}

/**
 * Checks whether a TS/TSX/JS/JSX snippet has zero executable statements (comment-only).
 *
 * @param lang - Fence language tag.
 * @param code - Trimmed code snippet.
 * @returns True if the snippet parses with zero AST statements.
 */
export function isCommentOnlyTsSnippet(lang, code) {
  const entry = SCRIPT_KINDS[lang]
  if (!entry) return false
  const sf = ts.createSourceFile(
    `example.${entry.ext}`,
    code,
    ts.ScriptTarget.Latest,
    true,
    entry.kind,
  )
  return sf.statements.length === 0
}

/**
 * Maps a `package.json` export target path (`./dist/...` or `./src/...`) to a source file.
 *
 * @param pkgAbs - Absolute package directory path.
 * @param target - Export target string or conditional export object.
 * @returns Absolute source file path, or null when unresolvable.
 */
function mapExportTargetToSource(pkgAbs, target) {
  const file =
    typeof target === 'string'
      ? target
      : (target?.types ?? target?.import ?? target?.default ?? target?.svelte)
  if (typeof file !== 'string') return null
  if (file.startsWith('./dist/')) {
    const stem = file
      .slice('./dist/'.length)
      .replace(/(\.d\.ts|\.d\.cts|\.d\.mts|\.js|\.jsx|\.cjs|\.mjs|\.svelte|\.vue)$/, '')
    for (const ext of [
      '.ts',
      '.tsx',
      '.mts',
      '.cts',
      '.js',
      '.mjs',
      '.cjs',
      '.svelte',
      '.vue',
      '/index.ts',
      '/index.tsx',
    ]) {
      const candidate = join(pkgAbs, 'src', `${stem}${ext}`)
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  if (file.startsWith('./src/')) {
    const candidate = join(pkgAbs, file)
    return existsSync(candidate) ? candidate : null
  }
  return null
}

/**
 * Builds a package entry resolver for a workspace root (`specifier -> absolute source file`).
 *
 * @param rootDir - Repository root directory.
 * @returns Resolver object with `resolveSpecifier(specifier)` and `collectExports(filePath)`.
 */
export function createWorkspaceExportResolver(rootDir) {
  const exactEntries = new Map()
  const wildcardEntries = []
  const exportCache = new Map()

  const registerManifest = (pkgAbs) => {
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(pkgAbs, 'package.json'), 'utf8'))
    } catch (_error) {
      return
    }
    if (typeof manifest.name !== 'string') return
    const hasExportsMap =
      manifest.exports && typeof manifest.exports === 'object' && !Array.isArray(manifest.exports)

    if (hasExportsMap) {
      if (Object.hasOwn(manifest.exports, '.')) {
        const rootMapped = mapExportTargetToSource(pkgAbs, manifest.exports['.'])
        if (rootMapped) exactEntries.set(manifest.name, rootMapped)
      }
      for (const [subKey, target] of Object.entries(manifest.exports)) {
        if (!subKey.startsWith('./') || subKey === './package.json') continue
        if (subKey.includes('*')) {
          wildcardEntries.push({ pkgName: manifest.name, pkgAbs, subKey, target })
          continue
        }
        const mapped = mapExportTargetToSource(pkgAbs, target)
        if (mapped) {
          exactEntries.set(`${manifest.name}${subKey.slice(1)}`, mapped)
        }
      }
    } else {
      const indexPath = join(pkgAbs, 'src', 'index.ts')
      if (existsSync(indexPath)) exactEntries.set(manifest.name, indexPath)
    }
  }

  const packagesRoot = join(rootDir, 'packages')
  if (existsSync(packagesRoot)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
        const fullPath = join(dir, entry.name)
        if (existsSync(join(fullPath, 'package.json'))) {
          registerManifest(fullPath)
        } else {
          walk(fullPath)
        }
      }
    }
    walk(packagesRoot)
  }

  const resolveSpecifier = (specifier) => {
    if (exactEntries.has(specifier)) return exactEntries.get(specifier)
    for (const entry of wildcardEntries) {
      if (!specifier.startsWith(`${entry.pkgName}/`)) continue
      const relSpec = `./${specifier.slice(entry.pkgName.length + 1)}`
      const [prefix, suffix] = entry.subKey.split('*')
      if (!relSpec.startsWith(prefix) || !relSpec.endsWith(suffix)) continue
      const star = relSpec.slice(prefix.length, relSpec.length - suffix.length)
      if (!star || star.includes('..')) continue
      const rawTarget =
        typeof entry.target === 'string'
          ? entry.target
          : (entry.target?.types ??
            entry.target?.import ??
            entry.target?.default ??
            entry.target?.svelte)
      if (typeof rawTarget !== 'string') continue
      const resolved = mapExportTargetToSource(entry.pkgAbs, rawTarget.replace('*', star))
      if (resolved) return resolved
    }
    return null
  }

  const resolveLocalFile = (fromFile, spec) => {
    const base = resolve(dirname(fromFile), spec)
    const candidates = []
    if (base.endsWith('.js') || base.endsWith('.jsx')) {
      const stem = base.replace(/\.jsx?$/, '')
      candidates.push(
        `${stem}.ts`,
        `${stem}.tsx`,
        `${stem}.d.ts`,
        `${stem}.js`,
        `${stem}.jsx`,
        `${stem}.svelte`,
        `${stem}.vue`,
        join(stem, 'index.ts'),
        join(stem, 'index.tsx'),
      )
    } else {
      candidates.push(
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.d.ts`,
        `${base}.js`,
        `${base}.svelte`,
        `${base}.vue`,
        join(base, 'index.ts'),
        join(base, 'index.tsx'),
      )
    }
    return candidates.find((candidate) => existsSync(candidate)) ?? null
  }

  const collectBindingNames = (nameNode, out) => {
    if (ts.isIdentifier(nameNode)) {
      out.add(nameNode.text)
    } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
      }
    }
  }

  const collectExports = (filePath, visited = new Set()) => {
    if (exportCache.has(filePath)) return exportCache.get(filePath)
    if (visited.has(filePath)) return { names: new Set(), hasUnresolvedWildcard: false }
    visited.add(filePath)

    const names = new Set()
    let hasUnresolvedWildcard = false

    if (filePath.endsWith('.svelte') || filePath.endsWith('.vue')) {
      names.add('default')
      const res = { names, hasUnresolvedWildcard: false }
      exportCache.set(filePath, res)
      return res
    }
    if (filePath.endsWith('.cjs')) {
      const res = { names, hasUnresolvedWildcard: true }
      exportCache.set(filePath, res)
      return res
    }

    let text
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (_error) {
      return { names, hasUnresolvedWildcard: true }
    }
    const kind =
      filePath.endsWith('.tsx') || filePath.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind)

    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt)) {
        if (stmt.exportClause) {
          if (ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) names.add(el.name.text)
          } else if (ts.isNamespaceExport(stmt.exportClause)) {
            names.add(stmt.exportClause.name.text)
          }
        } else if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text
          const target = spec.startsWith('.')
            ? resolveLocalFile(filePath, spec)
            : resolveSpecifier(spec)
          if (target) {
            const sub = collectExports(target, visited)
            for (const name of sub.names) names.add(name)
            if (sub.hasUnresolvedWildcard) hasUnresolvedWildcard = true
          } else {
            hasUnresolvedWildcard = true
          }
        }
        continue
      }
      if (ts.isExportAssignment(stmt)) {
        names.add('default')
        continue
      }
      const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined
      if (!modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)) continue
      if (modifiers.some((mod) => mod.kind === ts.SyntaxKind.DefaultKeyword)) names.add('default')
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          collectBindingNames(decl.name, names)
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isModuleDeclaration(stmt)) &&
        stmt.name &&
        ts.isIdentifier(stmt.name)
      ) {
        names.add(stmt.name.text)
      }
    }

    const res = { names, hasUnresolvedWildcard }
    exportCache.set(filePath, res)
    return res
  }

  return { resolveSpecifier, collectExports }
}

/**
 * Extracts a static string specifier from a string literal or no-substitution template literal.
 *
 * @param node - AST expression node.
 * @returns Specifier string, or null when dynamic.
 */
function extractStaticStringSpecifier(node) {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return null
}

/**
 * Verifies that every self-package module specifier (`pkgName` or `pkgName/...`)
 * across static imports, re-exports, dynamic `import()`, `import()` types, and
 * `require()` calls inside a code fence refers to a real `package.json` export
 * and exported symbol.
 *
 * @param lang - Fence language tag.
 * @param code - Trimmed code snippet.
 * @param pkgName - Package name from package.json.
 * @param exportResolver - Workspace export resolver.
 * @returns List of error messages for broken self-package references.
 */
function checkSelfPackageImports(lang, code, pkgName, exportResolver) {
  if (!pkgName || !exportResolver) return []
  const snippets = []
  if (Object.hasOwn(SCRIPT_KINDS, lang)) {
    snippets.push({ code, kind: SCRIPT_KINDS[lang].kind, ext: SCRIPT_KINDS[lang].ext })
  } else if (lang === 'svelte' || lang === 'vue') {
    for (const match of code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      snippets.push({ code: match[1], kind: ts.ScriptKind.TS, ext: 'ts' })
    }
  } else {
    return []
  }

  const isSelfSpec = (spec) => spec === pkgName || spec.startsWith(`${pkgName}/`)

  const resolveSelfTarget = (spec, verb) => {
    const targetFile = exportResolver.resolveSpecifier(spec)
    if (!targetFile) {
      errors.push(`${verb} unknown self-package subpath "${spec}"`)
      return null
    }
    return exportResolver.collectExports(targetFile)
  }

  const errors = []
  for (const snippet of snippets) {
    const sf = ts.createSourceFile(
      `example.${snippet.ext}`,
      snippet.code,
      ts.ScriptTarget.Latest,
      true,
      snippet.kind,
    )

    const visit = (node) => {
      if (ts.isImportDeclaration(node)) {
        const spec = extractStaticStringSpecifier(node.moduleSpecifier)
        if (spec && isSelfSpec(spec)) {
          const exported = resolveSelfTarget(spec, 'imports')
          if (exported && !exported.hasUnresolvedWildcard) {
            if (node.importClause?.name && !exported.names.has('default')) {
              errors.push(
                `default import "${node.importClause.name.text}" from "${spec}" does not exist (no default export)`,
              )
            }
            if (
              node.importClause?.namedBindings &&
              ts.isNamedImports(node.importClause.namedBindings)
            ) {
              for (const el of node.importClause.namedBindings.elements) {
                const importedName = el.propertyName ? el.propertyName.text : el.name.text
                if (!exported.names.has(importedName)) {
                  errors.push(`imports nonexistent symbol "${importedName}" from "${spec}"`)
                }
              }
            }
          }
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        const spec = extractStaticStringSpecifier(node.moduleSpecifier)
        if (spec && isSelfSpec(spec)) {
          const exported = resolveSelfTarget(spec, 're-exports')
          if (
            exported &&
            !exported.hasUnresolvedWildcard &&
            node.exportClause &&
            ts.isNamedExports(node.exportClause)
          ) {
            for (const el of node.exportClause.elements) {
              const sourceName = el.propertyName ? el.propertyName.text : el.name.text
              if (!exported.names.has(sourceName)) {
                errors.push(`re-exports nonexistent symbol "${sourceName}" from "${spec}"`)
              }
            }
          }
        }
      } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const spec = extractStaticStringSpecifier(node.arguments[0])
          if (spec && isSelfSpec(spec)) {
            resolveSelfTarget(spec, 'dynamically imports')
          }
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          const spec = extractStaticStringSpecifier(node.arguments[0])
          if (spec && isSelfSpec(spec)) {
            resolveSelfTarget(spec, 'requires')
          }
        }
      } else if (ts.isImportTypeNode(node)) {
        const spec = ts.isLiteralTypeNode(node.argument)
          ? extractStaticStringSpecifier(node.argument.literal)
          : null
        if (spec && isSelfSpec(spec)) {
          const exported = resolveSelfTarget(spec, 'type-imports')
          if (
            exported &&
            !exported.hasUnresolvedWildcard &&
            node.qualifier &&
            ts.isIdentifier(node.qualifier) &&
            !exported.names.has(node.qualifier.text)
          ) {
            errors.push(`type-imports nonexistent symbol "${node.qualifier.text}" from "${spec}"`)
          }
        }
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const spec = extractStaticStringSpecifier(node.moduleReference.expression)
        if (spec && isSelfSpec(spec)) {
          resolveSelfTarget(spec, 'requires')
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(sf)
  }

  return errors
}

/**
 * Counts em-dash characters (`\u2014`) in a string.
 *
 * @param value - Input string.
 * @returns Number of em-dash occurrences.
 */
function countEmDashes(value) {
  if (!value) return 0
  let count = 0
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 0x2014) count += 1
  }
  return count
}

/**
 * Analyzes a single package's `src/index.ts` text against all doc quality rules.
 *
 * @param text - Source text of `src/index.ts`.
 * @param options - Package context and ratchet limits.
 * @returns List of problem strings plus extracted metrics.
 */
export function analyzePackageIndex(text, options) {
  const {
    pkgRel,
    pkgName = '',
    indexRel = `${pkgRel}/src/index.ts`,
    maxChars = DEFAULT_MAX_EXAMPLE_CHARS,
    sizeAllowlist = {},
    emDashAllowlist = {},
    exportResolver = null,
  } = options

  const problems = []
  const moduleDoc = extractModuleJsDoc(text, indexRel)

  if (!moduleDoc) {
    const hasNonModuleExample = /@example\b/.test(text)
    if (hasNonModuleExample) {
      problems.push(
        `${indexRel}: found @example outside a top-level @module JSDoc (method-level @example cannot masquerade as module usage; add a top-level /** ... @example ... @module */ block)`,
      )
    } else {
      problems.push(`${indexRel}: missing top-level @module JSDoc with an @example block`)
    }
    return { problems, firstExampleChars: 0, emDashCount: 0, lang: null }
  }

  if (moduleDoc.unclosedFence) {
    problems.push(`${indexRel}:${moduleDoc.commentStartLine}: unclosed code fence in module JSDoc`)
  }

  const emDashText = [
    moduleDoc.description,
    ...moduleDoc.examples.map((ex) => ex.raw),
    ...moduleDoc.remarks.map((rem) => rem.raw),
  ].join('\n')
  const emDashCount = countEmDashes(emDashText)
  const allowedEmDashes = emDashAllowlist[pkgRel]
  if (emDashCount > 0) {
    if (allowedEmDashes === undefined) {
      problems.push(
        `${indexRel}: found ${emDashCount} em-dash character(s) in module summary, @example, or @remarks (use periods, colons, commas, or parentheses instead)`,
      )
    } else if (emDashCount > allowedEmDashes) {
      problems.push(
        `${indexRel}: em-dash count grew from ${allowedEmDashes} to ${emDashCount} in module summary, @example, or @remarks`,
      )
    }
  } else if (allowedEmDashes !== undefined) {
    problems.push(
      `${indexRel}: allowlist bloat: 0 em-dashes remain, remove "${pkgRel}" from doc-emdash-allowlist.json`,
    )
  }

  if (moduleDoc.examples.length === 0) {
    const hasNonModuleExample = /@example\b/.test(text)
    if (hasNonModuleExample) {
      problems.push(
        `${indexRel}: @module JSDoc has no @example (a method-level @example exists elsewhere in the file and does not count as module usage)`,
      )
    } else {
      problems.push(`${indexRel}: @module JSDoc is missing a module-level @example block`)
    }
    return { problems, firstExampleChars: 0, emDashCount, lang: null }
  }

  let firstFence = null
  for (let exIdx = 0; exIdx < moduleDoc.examples.length; exIdx++) {
    const ex = moduleDoc.examples[exIdx]
    const label = exIdx === 0 ? 'first @example' : `@example #${exIdx + 1}`
    const fences = parseExampleFences(ex.raw)
    if (exIdx === 0) firstFence = fences[0]

    for (const fence of fences) {
      if (fence.malformedFence) {
        problems.push(`${indexRel}:${ex.line}: malformed or unclosed code fence in ${label}`)
        continue
      }
      if (fence.empty) {
        problems.push(
          `${indexRel}:${ex.line}: empty @example block${exIdx === 0 ? '' : ` (#${exIdx + 1})`}`,
        )
        continue
      }
      if (!isSupportedFenceLang(fence.lang)) {
        problems.push(
          `${indexRel}:${ex.line}: unsupported code fence language "${fence.lang}" in ${label}`,
        )
        continue
      }

      if (Object.hasOwn(SCRIPT_KINDS, fence.lang)) {
        const syntaxError = checkExampleSyntax(fence.lang, fence.code)
        if (syntaxError) {
          problems.push(
            `${indexRel}:${ex.line}: ${label} (${fence.lang}) fails standalone syntax parsing: ${syntaxError}`,
          )
          continue
        }
        if (isCommentOnlyTsSnippet(fence.lang, fence.code)) {
          problems.push(
            `${indexRel}:${ex.line}: ${label} (${fence.lang}) contains only comments and no executable statements`,
          )
          continue
        }
      } else if (isCommentOnlyNonTsSnippet(fence.lang, fence.code)) {
        problems.push(
          `${indexRel}:${ex.line}: ${label} (${fence.lang}) contains only comments and no executable code`,
        )
        continue
      }

      const importErrors = checkSelfPackageImports(fence.lang, fence.code, pkgName, exportResolver)
      for (const err of importErrors) {
        problems.push(`${indexRel}:${ex.line}: ${label} (${fence.lang}) ${err}`)
      }
    }
  }

  const firstExampleChars = firstFence ? firstFence.code.length : 0
  if (firstFence && !firstFence.empty && !firstFence.malformedFence) {
    const allowedSize = sizeAllowlist[pkgRel]
    if (firstExampleChars > maxChars) {
      if (allowedSize === undefined) {
        problems.push(
          `${indexRel}:${moduleDoc.examples[0].line}: first @example is ${firstExampleChars} chars (limit ${maxChars}); shorten it or move advanced usage to a second @example`,
        )
      } else if (firstExampleChars > allowedSize) {
        problems.push(
          `${indexRel}:${moduleDoc.examples[0].line}: first @example grew from ${allowedSize} to ${firstExampleChars} chars (limit ${maxChars})`,
        )
      }
    } else if (allowedSize !== undefined) {
      problems.push(
        `${indexRel}: allowlist bloat: first @example is now ${firstExampleChars} chars (<= ${maxChars}); remove "${pkgRel}" from doc-quickstart-size-allowlist.json`,
      )
    }
  }

  return {
    problems,
    firstExampleChars,
    emDashCount,
    lang: firstFence ? firstFence.lang : null,
  }
}

/**
 * Loads a JSON allowlist file if present, returning an empty object if absent.
 *
 * @param filePath - Path to JSON file.
 * @returns Parsed allowlist object.
 */
function loadAllowlist(filePath) {
  if (!filePath || !existsSync(filePath)) return {}
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

/**
 * Runs a git command inside `repoDir` and returns trimmed stdout, or throws on failure.
 *
 * @param repoDir - Git repository root directory.
 * @param args - Arguments for `git`.
 * @returns Stdout string.
 */
function runGit(repoDir, args) {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  })
}

/**
 * Checks whether a directory is inside a git repository.
 *
 * @param repoDir - Candidate directory.
 * @returns True if git recognizes `repoDir` as a working tree.
 */
function isGitRepo(repoDir) {
  try {
    runGit(repoDir, ['rev-parse', '--git-dir'])
    return true
  } catch (_error) {
    return false
  }
}

/**
 * Checks whether `ref` resolves to a valid commit in `repoDir`.
 *
 * @param repoDir - Git repository root directory.
 * @param ref - Git revision specifier.
 * @returns True if `ref^{commit}` exists.
 */
function hasGitCommit(repoDir, ref) {
  try {
    runGit(repoDir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return true
  } catch (_error) {
    return false
  }
}

/**
 * Computes the git base revision for `--base=ci`.
 *
 * @param repoDir - Git repository root directory.
 * @param env - Environment variables.
 * @returns Resolved base ref/sha, or null when no prior commit applies.
 */
function resolveCiBase(repoDir, env) {
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    if (!env.GITHUB_BASE_REF) {
      throw new Error('--base=ci: pull_request event has no GITHUB_BASE_REF')
    }
    const base = runGit(repoDir, ['merge-base', `origin/${env.GITHUB_BASE_REF}`, 'HEAD']).trim()
    if (!base || !hasGitCommit(repoDir, base)) {
      throw new Error(
        `--base=ci: could not resolve merge-base for origin/${env.GITHUB_BASE_REF} in ${repoDir}`,
      )
    }
    return base
  }
  if (env.GITHUB_EVENT_NAME === 'push') {
    const before = (env.GITHUB_EVENT_BEFORE ?? '').trim()
    if (before === INITIAL_PUSH_ZERO_SHA) return null
    if (!before) {
      throw new Error('--base=ci: push event has no GITHUB_EVENT_BEFORE')
    }
    if (!hasGitCommit(repoDir, before)) {
      throw new Error(`--base=ci: push GITHUB_EVENT_BEFORE "${before}" is not an available commit`)
    }
    return before
  }
  if (hasGitCommit(repoDir, 'origin/main')) return 'origin/main'
  if (hasGitCommit(repoDir, 'HEAD')) return 'HEAD'
  throw new Error(`--base=ci: could not resolve a git base commit in ${repoDir}`)
}

/**
 * Resolves the effective git base revision for monotonic allowlist comparison.
 *
 * @param repoDir - Git repository root directory.
 * @param requestedBase - Explicit `--base` option (`undefined` for auto-detect, `null`/`'none'` to disable).
 * @param env - Process environment.
 * @returns `{ ref, reader }` or null when no git base comparison applies.
 */
function resolveBaseReader(repoDir, requestedBase, env = process.env) {
  if (requestedBase === null || requestedBase === 'none') return null

  const explicit = typeof requestedBase === 'string' && requestedBase.length > 0
  if (!isGitRepo(repoDir)) {
    if (explicit) {
      throw new Error(`--base=${requestedBase}: ${repoDir} is not a git repository`)
    }
    return null
  }

  let ref = null
  if (requestedBase === 'ci') {
    ref = resolveCiBase(repoDir, env)
  } else if (explicit) {
    if (!hasGitCommit(repoDir, requestedBase)) {
      throw new Error(`--base=${requestedBase}: names no commit in ${repoDir}`)
    }
    ref = requestedBase
  } else if (env.GITHUB_ACTIONS === 'true') {
    ref = resolveCiBase(repoDir, env)
  } else if (hasGitCommit(repoDir, 'origin/main')) {
    ref = 'origin/main'
  } else if (hasGitCommit(repoDir, 'HEAD')) {
    ref = 'HEAD'
  }

  if (!ref) return null

  const reader = (relPath) => {
    const posixPath = toPosix(relPath)
    const existsAtBase = runGit(repoDir, ['ls-tree', '--name-only', ref, '--', posixPath]).trim()
    if (!existsAtBase) return null
    return runGit(repoDir, ['show', `${ref}:${posixPath}`])
  }
  return { ref, reader }
}

/**
 * Compares a current numeric allowlist map against its base-revision copy to enforce
 * strictly monotonic shrinking (no added keys and no raised caps).
 *
 * @param label - Allowlist filename for diagnostics.
 * @param current - Current parsed allowlist object.
 * @param baseRaw - Raw JSON string at the base commit, or null if new file.
 * @param baseRef - Base revision label for diagnostics.
 * @returns List of monotonic growth violation messages.
 */
export function checkAllowlistMonotonicity(label, current, baseRaw, baseRef) {
  if (baseRaw === null) return []
  let base
  try {
    base = JSON.parse(baseRaw)
  } catch (_error) {
    return [`${label}: base revision ${baseRef} contains malformed JSON`]
  }

  const violations = []
  for (const [pkgRel, curCap] of Object.entries(current)) {
    if (!Object.hasOwn(base, pkgRel)) {
      violations.push(
        `${label}: allowlist growth vs ${baseRef}: added "${pkgRel}" (${JSON.stringify(curCap)}); allowlist is strictly shrink-only, remediate instead of adding entries`,
      )
    } else if (
      typeof curCap === 'number' &&
      typeof base[pkgRel] === 'number' &&
      curCap > base[pkgRel]
    ) {
      violations.push(
        `${label}: allowlist growth vs ${baseRef}: "${pkgRel}" cap increased from ${base[pkgRel]} to ${curCap}`,
      )
    }
  }
  return violations
}

/**
 * Runs the package documentation quality gate over a root directory or explicit file list.
 *
 * @param options - Gate configuration options.
 * @returns Check summary with problems and counts.
 */
export function checkPackageDocsQuality(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const gitRootDir = options.gitRootDir ?? process.env.MOL_INDEX_REPO ?? rootDir
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXAMPLE_CHARS
  const sizeAllowlistPath =
    options.sizeAllowlistPath ?? join(rootDir, 'scripts', 'doc-quickstart-size-allowlist.json')
  const emDashAllowlistPath =
    options.emDashAllowlistPath ?? join(rootDir, 'scripts', 'doc-emdash-allowlist.json')
  const targets = options.targets ?? []
  const fullScan = targets.length === 0

  const sizeAllowlist = loadAllowlist(sizeAllowlistPath)
  const emDashAllowlist = loadAllowlist(emDashAllowlistPath)
  const packages = fullScan
    ? discoverNonLocalePackages(rootDir)
    : resolveTargetPackages(rootDir, targets)

  const problems = []

  if (packages.length === 0) {
    return {
      filesChecked: 0,
      problems: [
        'check-package-docs-quality: found 0 non-locale package src/index.ts files to check',
      ],
      sizeAllowlistCount: Object.keys(sizeAllowlist).length,
      emDashAllowlistCount: Object.keys(emDashAllowlist).length,
    }
  }

  // Enforce monotonic shrinking against git base commit when available.
  const base = resolveBaseReader(gitRootDir, options.baseRef, options.env ?? process.env)
  if (base) {
    const sizeRel = toPosix(relative(rootDir, sizeAllowlistPath))
    const emDashRel = toPosix(relative(rootDir, emDashAllowlistPath))
    if (!sizeRel.startsWith('..')) {
      problems.push(
        ...checkAllowlistMonotonicity(
          'doc-quickstart-size-allowlist.json',
          sizeAllowlist,
          base.reader(sizeRel),
          base.ref,
        ),
      )
    }
    if (!emDashRel.startsWith('..')) {
      problems.push(
        ...checkAllowlistMonotonicity(
          'doc-emdash-allowlist.json',
          emDashAllowlist,
          base.reader(emDashRel),
          base.ref,
        ),
      )
    }
  }

  // Validate allowlist entries themselves for bloat or stale keys.
  const packageSet = new Set(packages.map((pkg) => pkg.pkgRel))
  for (const [pkgRel, cap] of Object.entries(sizeAllowlist)) {
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= maxChars) {
      problems.push(
        `doc-quickstart-size-allowlist.json: invalid entry "${pkgRel}": ${JSON.stringify(cap)} (must be > ${maxChars}; remove entries <= ${maxChars})`,
      )
    } else if (fullScan && !packageSet.has(pkgRel)) {
      problems.push(
        `doc-quickstart-size-allowlist.json: stale entry "${pkgRel}" does not match any non-locale package`,
      )
    }
  }

  for (const [pkgRel, cap] of Object.entries(emDashAllowlist)) {
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap <= 0) {
      problems.push(
        `doc-emdash-allowlist.json: invalid entry "${pkgRel}": ${JSON.stringify(cap)} (must be a positive integer)`,
      )
    } else if (fullScan && !packageSet.has(pkgRel)) {
      problems.push(
        `doc-emdash-allowlist.json: stale entry "${pkgRel}" does not match any non-locale package`,
      )
    }
  }

  const exportResolver = createWorkspaceExportResolver(rootDir)

  for (const pkg of packages) {
    if (pkg.missingIndex) {
      problems.push(`${pkg.pkgRel}: missing src/index.ts`)
      continue
    }
    const text = readFileSync(join(rootDir, pkg.indexRel), 'utf8')
    const analysis = analyzePackageIndex(text, {
      pkgRel: pkg.pkgRel,
      pkgName: pkg.pkgName,
      indexRel: pkg.indexRel,
      maxChars,
      sizeAllowlist,
      emDashAllowlist,
      exportResolver,
    })
    problems.push(...analysis.problems)
  }

  return {
    filesChecked: packages.length,
    problems,
    sizeAllowlistCount: Object.keys(sizeAllowlist).length,
    emDashAllowlistCount: Object.keys(emDashAllowlist).length,
  }
}

/**
 * Parses CLI arguments and runs the gate.
 *
 * @param argv - Process argument vector (excluding node and script path).
 * @returns Exit code (0 or 1).
 */
function runCli(argv) {
  let check = false
  let rootDir = DEFAULT_ROOT
  let sizeAllowlistPath
  let emDashAllowlistPath
  let baseRef
  let maxChars = DEFAULT_MAX_EXAMPLE_CHARS
  const targets = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = resolve(argv[++i])
    } else if (arg === '--allowlist' && argv[i + 1]) {
      sizeAllowlistPath = resolve(argv[++i])
    } else if (arg === '--emdash-allowlist' && argv[i + 1]) {
      emDashAllowlistPath = resolve(argv[++i])
    } else if (arg === '--base' && argv[i + 1]) {
      baseRef = argv[++i]
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length)
    } else if (arg === '--max-chars' && argv[i + 1]) {
      maxChars = Number(argv[++i])
    } else if (!arg.startsWith('--')) {
      targets.push(arg)
    }
  }

  let result
  try {
    result = checkPackageDocsQuality({
      rootDir,
      maxChars,
      sizeAllowlistPath,
      emDashAllowlistPath,
      baseRef,
      targets,
    })
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  if (result.filesChecked === 0) {
    console.error(`FAIL: ${result.problems[0]}`)
    return 1
  }

  if (result.problems.length === 0) {
    console.log(
      `OK: package docs quality passed (${result.filesChecked} package(s), size allowlist: ${result.sizeAllowlistCount}, em-dash allowlist: ${result.emDashAllowlistCount})`,
    )
    return 0
  }

  console.error(
    `FAIL: ${result.problems.length} package doc quality issue(s) across ${result.filesChecked} package(s):`,
  )
  for (const problem of result.problems) {
    console.error(`  - ${problem}`)
  }
  if (!check) {
    console.error('Run with --check in CI; fix each reported src/index.ts before committing.')
  }
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(runCli(process.argv.slice(2)))
}
