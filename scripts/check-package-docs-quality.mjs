#!/usr/bin/env node
/* global Buffer, console, process */
/**
 * Fleet-wide package documentation quality CI gate.
 *
 * Enforces authored-documentation quality and concision across all workspace
 * packages (including nested packages such as `packages/api/testing/mock-server`,
 * locale packages, and all concrete subpath entry points, checking module JSDoc
 * when present and exported declaration notes unconditionally):
 * 1. Module-level `@example` coverage inside the top-level `@module` JSDoc on
 *    non-locale root entry points (rejects method-level `@example` masquerading
 *    as module usage, empty `@example` tags, comment-only executable blocks,
 *    unsupported code fence dialects, and unclosed code fences).
 * 2. Standalone syntax parsing on ALL TS, TSX, JS, and JSX `@example` fences
 *    (via `ts.createSourceFile` in each declared dialect) plus verification
 *    that self-package imports (`from '@molecule/<this-pkg>'` or its subpaths)
 *    reference symbols actually exported by the package.
 * 3. Authored-documentation concision budgets (reported with exact `file:line`,
 *    block kind, measured size, and limit; zero automatic clipping):
 *    - Module summary: `<= 768` UTF-8 bytes (`DEFAULT_MAX_SUMMARY_BYTES`)
 *    - First `@example`: `<= 900` chars (`DEFAULT_MAX_EXAMPLE_CHARS`) and
 *      `<= 1,024` UTF-8 bytes (`DEFAULT_MAX_EXAMPLE_BYTES`)
 *    - Default module intro (summary + first `@example` + untitled `@remarks`
 *      before the first `###` topic heading): `<= 4,096` UTF-8 bytes
 *      (`DEFAULT_MAX_INTRO_BYTES`)
 *    - Default behavioral guarantees combined (`Behavioral Guarantees` /
 *      `Key Contracts` sections): `<= 1,536` UTF-8 bytes
 *      (`DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES`)
 *    - Aggregate default authored prose (summary + first `@example` + untitled
 *      `@remarks` + default `Behavioral Guarantees` / `Key Contracts`):
 *      `<= 3,072` UTF-8 bytes (`DEFAULT_MAX_AUTHORED_PROSE_BYTES`)
 *    - Individual default behavior bullet: `<= 384` UTF-8 bytes
 *      (`DEFAULT_MAX_BEHAVIOR_BULLET_BYTES`)
 *    - Exported declaration usage note (authored JSDoc prose excluding
 *      `@example` fences): `<= 512` UTF-8 bytes (`DEFAULT_MAX_EXPORT_NOTE_BYTES`)
 *    - Named `### <Topic>` section inside `@remarks`: `<= 4,096` UTF-8 bytes
 *      per topic (`DEFAULT_MAX_TOPIC_BYTES`)
 * 4. Zero em-dashes in module summaries, `@example`, and `@remarks` blocks
 *    (enforced with shrink-only legacy baselines).
 * 5. Locale package checks (valid `package.json`, `src/index.ts`, zero
 *    em-dashes in module JSDoc, without requiring `@example`) and optional
 *    bidirectional reconciliation of publishable workspace packages against
 *    `mlcl/registry.json` (`packages` + `pendingPackages`).
 * 6. Monotonic shrinking ratchets against a git base revision (`--base <ref>`)
 *    on `doc-quickstart-size-allowlist.json`, `doc-emdash-allowlist.json`, and
 *    `package-docs-baseline.json` so legacy entries can never grow or re-enter.
 *
 * Fails closed (exit 1) if zero files are checked.
 *
 * Usage:
 *   node scripts/check-package-docs-quality.mjs
 *   node scripts/check-package-docs-quality.mjs --check
 *   node scripts/check-package-docs-quality.mjs --check --base=HEAD
 *   node scripts/check-package-docs-quality.mjs --check --base=ci
 *   node scripts/check-package-docs-quality.mjs --check --registry ../molecule-workspace/mlcl/registry.json
 *   node scripts/check-package-docs-quality.mjs --write-baseline
 *   node scripts/check-package-docs-quality.mjs --check <files-or-package-dirs...>
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/** Default UTF-8 byte cap for each module summary description. */
export const DEFAULT_MAX_SUMMARY_BYTES = 768
/** Default character cap for each package's first module `@example`. */
export const DEFAULT_MAX_EXAMPLE_CHARS = 900
/** Default UTF-8 byte cap for each package's first module `@example`. */
export const DEFAULT_MAX_EXAMPLE_BYTES = 1_024
/** Default UTF-8 byte cap for default module intro (summary + first example + untitled remarks). */
export const DEFAULT_MAX_INTRO_BYTES = 4_096
/** Default UTF-8 byte cap for combined default behavioral guarantees bullets. */
export const DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES = 1_536
/** Default UTF-8 byte cap for aggregate default authored prose (including first `@example` and default behavioral guarantees). */
export const DEFAULT_MAX_AUTHORED_PROSE_BYTES = 3_072
/** Default UTF-8 byte cap for an individual default behavior bullet. */
export const DEFAULT_MAX_BEHAVIOR_BULLET_BYTES = 384
/** Default UTF-8 byte cap for an exported declaration's authored JSDoc usage prose. */
export const DEFAULT_MAX_EXPORT_NOTE_BYTES = 512
/** Default UTF-8 byte cap for each named `### <Topic>` section inside `@remarks`. */
export const DEFAULT_MAX_TOPIC_BYTES = 4_096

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
const BASELINE_NUMERIC_FIELDS = [
  'summaryBytes',
  'firstExampleChars',
  'firstExampleBytes',
  'introBytes',
  'behavioralGuaranteesBytes',
  'defaultAuthoredProseBytes',
  'maxBehaviorBulletBytes',
  'emDashCount',
]
const AGGREGATE_BASELINE_FIELDS = new Set([
  'behavioralGuaranteesBytes',
  'defaultAuthoredProseBytes',
  'maxBehaviorBulletBytes',
])
const MODULE_ONLY_BASELINE_FIELDS = [
  'summaryBytes',
  'firstExampleChars',
  'firstExampleBytes',
  'introBytes',
  'behavioralGuaranteesBytes',
  'defaultAuthoredProseBytes',
  'maxBehaviorBulletBytes',
  'emDashCount',
  'topics',
]
const ROOT_NON_LOCALE_FORBIDDEN_BASELINE_FIELDS = new Set(['firstExampleChars', 'emDashCount'])
const ALLOWED_BASELINE_FIELDS = new Set([...BASELINE_NUMERIC_FIELDS, 'exportNotes', 'topics'])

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
 * Computes the UTF-8 byte length of a string.
 *
 * @param value - Input string.
 * @returns UTF-8 byte count.
 */
function utf8Bytes(value) {
  return Buffer.byteLength(value ?? '', 'utf8')
}

/**
 * Checks whether a value is a non-null plain object (not an array).
 *
 * @param value - Candidate value.
 * @returns True if plain object.
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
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
 * Reads and validates a package manifest at `manifestPath`.
 *
 * @param manifestPath - Absolute path to `package.json`.
 * @param pkgRel - Relative package path for diagnostics.
 * @returns Parsed manifest object (or null) and any validation error message.
 */
function readPackageManifest(manifestPath, pkgRel) {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isPlainObject(parsed)) {
      return {
        manifest: null,
        manifestError: `${pkgRel}/package.json: manifest must be a JSON object`,
      }
    }
    if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
      return {
        manifest: parsed,
        manifestError: `${pkgRel}/package.json: missing or invalid "name" field`,
      }
    }
    if (
      parsed.version !== undefined &&
      (typeof parsed.version !== 'string' || parsed.version.trim().length === 0)
    ) {
      return {
        manifest: parsed,
        manifestError: `${pkgRel}/package.json: invalid "version" field`,
      }
    }
    return { manifest: parsed, manifestError: null }
  } catch (error) {
    return {
      manifest: null,
      manifestError: `${pkgRel}/package.json: malformed JSON (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

/**
 * Builds a workspace package descriptor from an absolute package directory.
 *
 * @param rootDir - Repository root directory.
 * @param fullPath - Absolute package directory path.
 * @returns Package descriptor object.
 */
function buildPackageDescriptor(rootDir, fullPath) {
  const pkgRel = toPosix(relative(rootDir, fullPath))
  const manifestPath = join(fullPath, 'package.json')
  const { manifest, manifestError } = readPackageManifest(manifestPath, pkgRel)
  const pkgName = typeof manifest?.name === 'string' ? manifest.name : ''
  const isLocale = isLocalePackage(pkgRel, pkgName)
  const isPrivate = manifest?.private === true
  const indexRel = `${pkgRel}/src/index.ts`
  const hasIndex = existsSync(join(rootDir, indexRel))
  return {
    pkgRel,
    pkgName,
    indexRel,
    missingIndex: !hasIndex,
    isLocale,
    isPrivate,
    manifest,
    manifestError,
  }
}

/**
 * Walks `packages/` and discovers ALL workspace package directories, including
 * nested packages under another package manifest (skipping `SKIP_DIRS` and
 * `'src'` once inside a package directory so test fixtures under `src/` are
 * never traversed).
 *
 * @param rootDir - Repository root directory.
 * @returns Sorted list of workspace package descriptors.
 */
export function discoverAllWorkspacePackages(rootDir) {
  const packagesRoot = join(rootDir, 'packages')
  if (!existsSync(packagesRoot)) return []

  const results = []
  const walk = (dir, insidePackage = false) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      if (insidePackage && entry.name === 'src') continue
      const fullPath = join(dir, entry.name)
      const manifestPath = join(fullPath, 'package.json')
      if (existsSync(manifestPath)) {
        results.push(buildPackageDescriptor(rootDir, fullPath))
        // Continue walking subdirectories so nested packages (e.g. packages/api/testing/mock-server)
        // under another package manifest are discovered while skipping `src/`.
        walk(fullPath, true)
      } else {
        walk(fullPath, insidePackage)
      }
    }
  }
  walk(packagesRoot, false)
  results.sort((a, b) => a.pkgRel.localeCompare(b.pkgRel))
  return results
}

/**
 * Walks `packages/` and discovers all non-locale package directories.
 *
 * @param rootDir - Repository root directory.
 * @returns Sorted list of non-locale package descriptors.
 */
export function discoverNonLocalePackages(rootDir) {
  return discoverAllWorkspacePackages(rootDir).filter(
    (pkg) => !pkg.isLocale && !(pkg.missingIndex && pkg.isPrivate),
  )
}

/**
 * Walks `packages/` and discovers all locale package directories.
 *
 * @param rootDir - Repository root directory.
 * @returns Sorted list of locale package descriptors.
 */
export function discoverLocalePackages(rootDir) {
  return discoverAllWorkspacePackages(rootDir).filter(
    (pkg) => pkg.isLocale && !(pkg.missingIndex && pkg.isPrivate),
  )
}

/**
 * Locates the nearest enclosing package directory under `packages/` for a path.
 *
 * @param rootDir - Repository root directory.
 * @param absPath - Absolute file or directory path.
 * @returns Absolute package directory path, or null when outside `packages/`.
 */
function findEnclosingPackageDir(rootDir, absPath) {
  const packagesRoot = resolve(rootDir, 'packages')
  const normalized = resolve(absPath)
  if (normalized !== packagesRoot && !normalized.startsWith(`${packagesRoot}${sep}`)) {
    return null
  }
  const stat = statSync(normalized)
  let current = stat.isDirectory() ? normalized : dirname(normalized)
  while (current !== packagesRoot && current.startsWith(`${packagesRoot}${sep}`)) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/**
 * Resolves explicit CLI path arguments (package dirs or source files) into
 * workspace package descriptors.
 *
 * @param rootDir - Repository root directory.
 * @param inputs - File or directory paths.
 * @param options - Resolution options (`includeLocales` defaults to `false`).
 * @returns Deduplicated sorted list of package descriptors.
 */
export function resolveTargetPackages(rootDir, inputs, options = {}) {
  const includeLocales = options.includeLocales ?? false
  const byPkg = new Map()
  for (const raw of inputs) {
    const abs = resolve(rootDir, raw)
    if (!existsSync(abs)) continue
    const pkgDir = findEnclosingPackageDir(rootDir, abs)
    if (!pkgDir) continue
    const pkg = buildPackageDescriptor(rootDir, pkgDir)
    if (!includeLocales && pkg.isLocale) continue
    if (pkg.missingIndex && pkg.isPrivate) continue
    byPkg.set(pkg.pkgRel, pkg)
  }
  return [...byPkg.values()].sort((a, b) => a.pkgRel.localeCompare(b.pkgRel))
}

/**
 * Extracts and parses the top-level `@module` JSDoc block from a source file.
 *
 * Only leading `/** ... *\/` comments before the first statement (or EOF in a
 * comment-only file) carrying a top-level `@module` tag are accepted. A
 * method-level `@example` on an export declaration is never treated as module
 * documentation.
 *
 * @param text - Source file contents.
 * @param fileName - File path for diagnostics.
 * @returns Parsed module JSDoc info, or null if no top-level `@module` JSDoc exists.
 */
export function extractModuleJsDoc(text, fileName = 'src/index.ts') {
  const sourceFile = ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') || fileName.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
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
    const descSlice = contentLines.slice(0, firstTagLine)
    const firstNonEmptyDescOffset = descSlice.findIndex((line) => line.trim().length > 0)
    const descriptionLine =
      firstNonEmptyDescOffset >= 0 ? commentStartLine + firstNonEmptyDescOffset : commentStartLine
    const description = descSlice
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
      const rawLines = sameLineRest ? [sameLineRest, ...bodyLines] : bodyLines
      const firstNonEmptyOffset = rawLines.findIndex((line) => line.trim().length > 0)
      const bodyStartLine = sameLineRest
        ? commentStartLine + entry.line
        : commentStartLine + entry.line + 1 + Math.max(0, firstNonEmptyOffset)
      const raw = rawLines.join('\n').trim()
      const block = { raw, line: commentStartLine + entry.line, bodyStartLine }
      if (entry.tag === '@example') examples.push(block)
      else remarks.push(block)
    }

    return {
      description,
      descriptionLine,
      examples,
      remarks,
      unclosedFence: inFence,
      commentStartLine,
    }
  }

  return null
}

/**
 * Splits `@remarks` blocks into the untitled intro prose appearing before the
 * first `### <Topic>` heading and an ordered list of named `### <Topic>`
 * sections (ignoring `###` lines inside fenced code blocks).
 *
 * @param remarksBlocks - Parsed `@remarks` blocks from `extractModuleJsDoc`.
 * @returns `{ untitledIntro, topics }` where each topic has `{ name, key, line, text, bytes }`.
 */
export function splitRemarksTopics(remarksBlocks) {
  const untitledParts = []
  const rawTopics = []

  for (const rem of remarksBlocks) {
    if (!rem.raw) continue
    const lines = rem.raw.split('\n')
    const baseLine = rem.bodyStartLine ?? rem.line
    let inFence = false
    let currentTopic = null
    const untitled = []

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (trimmed.startsWith('```')) {
        inFence = !inFence
      }
      const match = !inFence ? /^###\s+(.+?)\s*$/.exec(trimmed) : null
      if (match) {
        if (currentTopic) rawTopics.push(currentTopic)
        currentTopic = {
          name: match[1].trim(),
          line: baseLine + i,
          lines: [lines[i]],
        }
      } else if (currentTopic) {
        currentTopic.lines.push(lines[i])
      } else {
        untitled.push(lines[i])
      }
    }
    if (currentTopic) rawTopics.push(currentTopic)
    const untitledText = untitled.join('\n').trim()
    if (untitledText) untitledParts.push(untitledText)
  }

  const seenNames = new Map()
  const topics = rawTopics.map((topic) => {
    const count = (seenNames.get(topic.name) ?? 0) + 1
    seenNames.set(topic.name, count)
    const key = count === 1 ? topic.name : `${topic.name} (#${count})`
    const text = topic.lines.join('\n').trim()
    return {
      name: topic.name,
      key,
      line: topic.line,
      text,
      bytes: utf8Bytes(text),
    }
  })

  return {
    untitledIntro: untitledParts.join('\n\n'),
    topics,
  }
}

/**
 * Checks whether a Markdown heading title names a default behavioral-guarantees
 * section (`Behavioral Guarantees` or `Key Contracts`).
 *
 * @param title - Heading title text.
 * @returns True if this heading is a default guarantees section.
 */
function isDefaultGuaranteesHeading(title) {
  return /^(?:behavioral\s+guarantees|key\s+contracts)\b/i.test(title.replace(/[`*_]/g, '').trim())
}

/**
 * Extracts individual default behavioral-guarantee bullets from one section text
 * (module description or one `@remarks` block), ignoring fenced code blocks and
 * Markdown tables and joining wrapped bullet continuations.
 *
 * @param text - Section text.
 * @param startLine - 1-based line number of line 0 of `text`.
 * @returns List of `{ text, line, bytes }` bullet descriptors.
 */
function extractBehaviorBulletsFromText(text, startLine = 1) {
  if (!text) return []
  const lines = text.split('\n')
  const bullets = []
  let inFence = false
  let inGuaranteesLevel = null
  let currentParagraph = []
  let currentIndent = null
  let currentLine = startLine
  let parentPrefix = null

  const flushParagraph = () => {
    if (currentParagraph.length === 0) return
    const raw = currentParagraph.join(' ').trim()
    const paraIndent = currentIndent ?? 0
    const paraLine = currentLine
    currentParagraph = []
    currentIndent = null
    if (!raw) return
    if (/^[-•*]\s+\[\s*\]/.test(raw)) return
    const cleaned = raw
      .replace(/^[-•*]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) return
    if (/^[^:]{2,96}:\s*$/.test(cleaned)) {
      parentPrefix = { indent: paraIndent, label: cleaned.replace(/:\s*$/, '').trim() }
      return
    }
    let finalText = cleaned
    if (parentPrefix !== null && paraIndent > parentPrefix.indent) {
      finalText = `${parentPrefix.label}: ${cleaned}`
    } else if (parentPrefix !== null && paraIndent <= parentPrefix.indent) {
      parentPrefix = null
    }
    bullets.push({
      text: finalText,
      line: paraLine,
      bytes: utf8Bytes(finalText),
    })
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(?:```|~~~)/.test(line)) {
      flushParagraph()
      parentPrefix = null
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const headingMatch = /^(#{2,4})\s+(.+?)\s*#*\s*$/.exec(line.trim())
    if (headingMatch) {
      flushParagraph()
      parentPrefix = null
      const level = headingMatch[1].length
      if (isDefaultGuaranteesHeading(headingMatch[2])) {
        inGuaranteesLevel = level
      } else if (inGuaranteesLevel !== null && level <= inGuaranteesLevel) {
        inGuaranteesLevel = null
      }
      continue
    }

    if (inGuaranteesLevel === null) {
      if (/^\s*(?:behavioral\s+guarantees|key\s+contracts)\s*:\s*$/i.test(line)) {
        inGuaranteesLevel = 99
      }
      continue
    }

    const indent = (line.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '  ').length
    const trimmed = line.trim()
    if (!trimmed || /^\|/.test(trimmed)) {
      flushParagraph()
      parentPrefix = null
      continue
    }
    if (/^[-•*]\s+/.test(trimmed)) {
      flushParagraph()
      currentIndent = indent
      currentLine = startLine + i
      currentParagraph.push(trimmed)
      continue
    }
    if (currentIndent === null) {
      currentIndent = indent
      currentLine = startLine + i
    }
    currentParagraph.push(trimmed)
  }

  flushParagraph()
  return bullets
}

/**
 * Extracts all default behavioral guarantees (`Behavioral Guarantees` /
 * `Key Contracts`) bullets across a parsed `@module` JSDoc block.
 *
 * @param moduleDoc - Parsed result from `extractModuleJsDoc`.
 * @returns `{ bullets, totalBytes, maxBulletBytes, firstLine }`.
 */
export function extractDefaultBehavioralGuarantees(moduleDoc) {
  if (!moduleDoc) {
    return { bullets: [], totalBytes: 0, maxBulletBytes: 0, firstLine: 1 }
  }
  const bullets = [
    ...extractBehaviorBulletsFromText(moduleDoc.description, moduleDoc.descriptionLine),
    ...moduleDoc.remarks.flatMap((rem) =>
      extractBehaviorBulletsFromText(rem.raw, rem.bodyStartLine ?? rem.line),
    ),
  ]
  const totalBytes =
    bullets.length > 0 ? utf8Bytes(bullets.map((bullet) => bullet.text).join('\n')) : 0
  const maxBulletBytes = bullets.reduce((max, bullet) => Math.max(max, bullet.bytes), 0)
  const firstLine = bullets[0]?.line ?? moduleDoc.commentStartLine
  return { bullets, totalBytes, maxBulletBytes, firstLine }
}

/**
 * Extracts authored JSDoc usage prose from one declaration's raw `/** ... *\/`
 * comment, excluding `@example` code fences (and unfenced `@example` tag bodies).
 *
 * @param rawComment - Raw `/** ... *\/` comment string.
 * @returns Trimmed usage prose string.
 */
export function extractExportNoteProse(rawComment) {
  const lines = rawComment
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*\*\s?/, '')
        .split('*\\/')
        .join('*/'),
    )

  const kept = []
  let i = 0
  let inFence = false

  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      kept.push(lines[i])
      i += 1
      continue
    }

    if (!inFence && /^@example(?:\s|$)/.test(trimmed)) {
      // Find the boundary of this @example tag (next @tag outside a fence, or EOF).
      let endIdx = i + 1
      let scanFence = false
      let sawFence = false
      let lastFenceCloseIdx = -1
      while (endIdx < lines.length) {
        const t = lines[endIdx].trim()
        if (t.startsWith('```')) {
          scanFence = !scanFence
          sawFence = true
          if (!scanFence) lastFenceCloseIdx = endIdx
          endIdx += 1
          continue
        }
        if (!scanFence && /^@[a-zA-Z]/.test(t)) break
        endIdx += 1
      }

      if (sawFence && lastFenceCloseIdx >= i + 1) {
        // Skip the @example tag line and every fenced code block inside it,
        // while preserving any trailing non-fenced prose written after the closing fence.
        let j = i + 1
        let exFence = false
        while (j <= lastFenceCloseIdx) {
          const t = lines[j].trim()
          if (t.startsWith('```')) {
            exFence = !exFence
          } else if (!exFence && t.length > 0) {
            // Short caption text between @example and its fence is part of the example block.
          }
          j += 1
        }
        i = lastFenceCloseIdx + 1
      } else {
        // Unfenced @example block: skip until the next @tag or end of comment.
        i = endIdx
      }
      continue
    }

    kept.push(lines[i])
    i += 1
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Extracts exported declaration names from a top-level statement.
 *
 * @param stmt - TypeScript AST statement.
 * @returns Array of exported symbol names (empty when not an exported declaration).
 */
function getExportedStatementNames(stmt) {
  if (ts.isExportAssignment(stmt)) {
    return ['default']
  }
  const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined
  if (!modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)) {
    return []
  }
  const names = []
  if (ts.isVariableStatement(stmt)) {
    const collect = (node) => {
      if (ts.isIdentifier(node)) names.push(node.text)
      else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
        for (const el of node.elements) {
          if (ts.isBindingElement(el)) collect(el.name)
        }
      }
    }
    for (const decl of stmt.declarationList.declarations) collect(decl.name)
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
    names.push(stmt.name.text)
  } else if (modifiers.some((mod) => mod.kind === ts.SyntaxKind.DefaultKeyword)) {
    names.push('default')
  }
  return names
}

/**
 * Extracts exported declarations' authored JSDoc usage notes from a single
 * source file's text.
 *
 * @param text - Source file text.
 * @param fileRel - POSIX relative path for diagnostics.
 * @param filterNames - Optional Set of symbol names to include (`null` = all exports).
 * @returns List of `{ name, fileRel, line, bytes }` descriptors.
 */
export function extractExportNotesFromText(text, fileRel, filterNames = null) {
  const kind =
    fileRel.endsWith('.tsx') || fileRel.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileRel, text, ts.ScriptTarget.Latest, true, kind)
  const notes = []

  for (const stmt of sf.statements) {
    const exportedNames = getExportedStatementNames(stmt)
    if (exportedNames.length === 0) continue
    const matchingNames = filterNames
      ? exportedNames.filter((name) => filterNames.has(name))
      : exportedNames
    if (matchingNames.length === 0) continue

    const ranges = ts.getLeadingCommentRanges(text, stmt.pos) ?? []
    let docRange = null
    for (let i = ranges.length - 1; i >= 0; i--) {
      const r = ranges[i]
      if (r.kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue
      const raw = text.slice(r.pos, r.end)
      if (!raw.startsWith('/**')) continue
      if (/(^|\n)\s*\*?\s*@module\b/.test(raw)) continue
      docRange = r
      break
    }
    if (!docRange) continue

    const rawComment = text.slice(docRange.pos, docRange.end)
    const prose = extractExportNoteProse(rawComment)
    if (prose.length === 0) continue
    const line = text.slice(0, docRange.pos).split('\n').length
    notes.push({
      name: matchingNames.join(', '),
      fileRel,
      line,
      bytes: utf8Bytes(prose),
    })
  }

  return notes
}

/**
 * Resolves a relative module specifier from `fromFile` to an existing local file.
 *
 * @param fromFile - Absolute path of the importing/re-exporting file.
 * @param spec - Relative specifier starting with `.`.
 * @returns Absolute path to target file, or null.
 */
function resolveLocalModuleFile(fromFile, spec) {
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

/**
 * Collects exported declarations' JSDoc usage notes reachable from an entry
 * point by traversing local relative re-exports within the same package.
 *
 * @param entryAbs - Absolute path to the entry point source file.
 * @param rootDir - Repository root directory.
 * @param pkgAbs - Absolute path to the owning package directory.
 * @returns List of `{ name, fileRel, line, bytes }` descriptors.
 */
export function collectPackageExportNotes(entryAbs, rootDir, pkgAbs) {
  const pkgBoundary = `${resolve(pkgAbs)}${sep}`
  const visitedAll = new Set()
  const visitedNames = new Map()
  const notes = []
  const seenNoteKey = new Set()

  const visit = (fileAbs, filterNames) => {
    const norm = resolve(fileAbs)
    if (!norm.startsWith(pkgBoundary)) return
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(norm)) return

    let effectiveFilter = filterNames
    if (visitedAll.has(norm)) return
    if (filterNames === null) {
      visitedAll.add(norm)
    } else {
      let seen = visitedNames.get(norm)
      if (!seen) {
        seen = new Set()
        visitedNames.set(norm, seen)
      }
      const unseen = new Set()
      for (const name of filterNames) {
        if (!seen.has(name)) {
          seen.add(name)
          unseen.add(name)
        }
      }
      if (unseen.size === 0) return
      effectiveFilter = unseen
    }

    let text
    try {
      text = readFileSync(norm, 'utf8')
    } catch (_error) {
      return
    }
    const fileRel = toPosix(relative(rootDir, norm))
    for (const note of extractExportNotesFromText(text, fileRel, effectiveFilter)) {
      const dedupKey = `${note.fileRel}:${note.line}:${note.name}`
      if (!seenNoteKey.has(dedupKey)) {
        seenNoteKey.add(dedupKey)
        notes.push(note)
      }
    }

    const kind =
      norm.endsWith('.tsx') || norm.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(fileRel, text, ts.ScriptTarget.Latest, true, kind)

    for (const stmt of sf.statements) {
      if (
        !ts.isExportDeclaration(stmt) ||
        !stmt.moduleSpecifier ||
        !ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        continue
      }
      const spec = stmt.moduleSpecifier.text
      if (!spec.startsWith('.')) continue
      const target = resolveLocalModuleFile(norm, spec)
      if (!target) continue

      if (!stmt.exportClause) {
        visit(target, effectiveFilter)
      } else if (ts.isNamedExports(stmt.exportClause)) {
        const subNames = new Set()
        for (const el of stmt.exportClause.elements) {
          const exportedAs = el.name.text
          const sourceName = el.propertyName ? el.propertyName.text : el.name.text
          if (effectiveFilter === null || effectiveFilter.has(exportedAs)) {
            subNames.add(sourceName)
          }
        }
        if (subNames.size > 0) visit(target, subNames)
      }
    }
  }

  visit(entryAbs, null)
  return notes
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
 * Discovers concrete subpath entry points from a package's `package.json`
 * `exports` map (mapping `./dist/*.js` to `./src/*.ts`), deduplicated against
 * the package's root `src/index.ts` and against duplicate subpath aliases.
 *
 * @param rootDir - Repository root directory.
 * @param pkg - Workspace package descriptor.
 * @returns Sorted array of `{ subKey, baselineKey, sourceRel, sourceAbs }` descriptors.
 */
export function discoverPackageSubpathEntries(rootDir, pkg) {
  const exportsMap = pkg.manifest?.exports
  if (!isPlainObject(exportsMap)) return []
  const pkgAbs = join(rootDir, pkg.pkgRel)
  const rootIndexAbs = resolve(rootDir, pkg.indexRel)
  const seenSourceFiles = new Set([rootIndexAbs])
  const entries = []

  for (const subKey of Object.keys(exportsMap).sort()) {
    if (!subKey.startsWith('./') || subKey === './package.json' || subKey.includes('*')) continue
    const sourceAbs = mapExportTargetToSource(pkgAbs, exportsMap[subKey])
    if (!sourceAbs) continue
    const normalizedAbs = resolve(sourceAbs)
    if (seenSourceFiles.has(normalizedAbs)) continue
    if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(normalizedAbs)) continue
    seenSourceFiles.add(normalizedAbs)
    entries.push({
      subKey,
      baselineKey: `${pkg.pkgRel}#${subKey}`,
      sourceRel: toPosix(relative(rootDir, normalizedAbs)),
      sourceAbs: normalizedAbs,
    })
  }

  return entries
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
    const walk = (dir, insidePackage = false) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
        if (insidePackage && entry.name === 'src') continue
        const fullPath = join(dir, entry.name)
        if (existsSync(join(fullPath, 'package.json'))) {
          registerManifest(fullPath)
          // Continue walking subdirectories so nested packages are registered too.
          walk(fullPath, true)
        } else {
          walk(fullPath, insidePackage)
        }
      }
    }
    walk(packagesRoot, false)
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
            ? resolveLocalModuleFile(filePath, spec)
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
 * Checks a single numeric baseline metric for budget/growth/bloat violations.
 *
 * @param params - Metric parameters and diagnostic templates.
 * @param problems - Output array of problem messages.
 */
function checkBaselineMetric(params, problems) {
  const { fileRel, line, baselineKey, field, label, measured, limit, cap, unit, fixHint } = params
  if (measured > limit) {
    if (cap === undefined) {
      problems.push(
        `${fileRel}:${line}: ${label} is ${measured} ${unit} (limit ${limit} ${unit}); ${fixHint}`,
      )
    } else if (measured > cap) {
      problems.push(
        `${fileRel}:${line}: ${label} grew from ${cap} to ${measured} ${unit} (limit ${limit} ${unit})`,
      )
    }
  } else if (cap !== undefined) {
    problems.push(
      `${fileRel}: baseline bloat: ${label} is now ${measured} ${unit} (<= ${limit} ${unit}); remove "${field}" for "${baselineKey}" from package-docs-baseline.json`,
    )
  }
}

/**
 * Checks exported declaration JSDoc usage notes against `maxExportNoteBytes`
 * using per-export baseline caps (`baselineEntry.exportNotes`) so a newly
 * added oversized export cannot hide behind another export's legacy baseline.
 *
 * @param exportNotes - Collected export note descriptors for the entry point.
 * @param context - File label, baseline key, cap limit, and baseline entry.
 * @param problems - Output array of problem messages.
 * @returns Observed maximum byte size and sorted over-budget export map.
 */
function checkExportNotes(exportNotes, context, problems) {
  const { indexRel, baselineKey, maxExportNoteBytes, baselineEntry } = context
  const baselineExportNotes = isPlainObject(baselineEntry.exportNotes)
    ? baselineEntry.exportNotes
    : {}
  const maxBytesByName = new Map()
  const overBudgetExportNotes = {}
  let observedMaxExportNoteBytes = 0

  for (const note of exportNotes) {
    if (note.bytes > observedMaxExportNoteBytes) observedMaxExportNoteBytes = note.bytes
    const prevMax = maxBytesByName.get(note.name) ?? 0
    if (note.bytes > prevMax) maxBytesByName.set(note.name, note.bytes)

    if (note.bytes > maxExportNoteBytes) {
      const prevOver = overBudgetExportNotes[note.name] ?? 0
      if (note.bytes > prevOver) overBudgetExportNotes[note.name] = note.bytes

      const noteCap = baselineExportNotes[note.name]
      if (noteCap === undefined) {
        problems.push(
          `${note.fileRel}:${note.line}: export note for "${note.name}" is ${note.bytes} UTF-8 bytes (limit ${maxExportNoteBytes} UTF-8 bytes); tighten the export JSDoc or move detail to a named ### <Topic> section`,
        )
      } else if (note.bytes > noteCap) {
        problems.push(
          `${note.fileRel}:${note.line}: export note for "${note.name}" grew from ${noteCap} to ${note.bytes} UTF-8 bytes (limit ${maxExportNoteBytes} UTF-8 bytes)`,
        )
      }
    }
  }

  for (const exportName of Object.keys(baselineExportNotes)) {
    const observed = maxBytesByName.get(exportName)
    if (observed === undefined) {
      problems.push(
        `${indexRel}: baseline bloat: export note "${exportName}" no longer exists; remove exportNotes["${exportName}"] for "${baselineKey}" from package-docs-baseline.json`,
      )
    } else if (observed <= maxExportNoteBytes) {
      problems.push(
        `${indexRel}: baseline bloat: export note for "${exportName}" is now ${observed} UTF-8 bytes (<= ${maxExportNoteBytes} UTF-8 bytes); remove exportNotes["${exportName}"] for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
  }

  const sortedOverBudget = {}
  for (const name of Object.keys(overBudgetExportNotes).sort()) {
    sortedOverBudget[name] = overBudgetExportNotes[name]
  }

  return { observedMaxExportNoteBytes, overBudgetExportNotes: sortedOverBudget }
}

/**
 * Analyzes a single entry point source file (`src/index.ts` or a concrete
 * subpath entry point) against all doc quality and authored-doc concision rules.
 *
 * @param text - Source text of the entry point file.
 * @param options - Package context, budgets, and ratchet baselines.
 * @returns Analysis result containing `problems`, metrics, and `computedBaselineEntry`.
 */
export function analyzePackageIndex(text, options) {
  const {
    pkgRel,
    pkgName = '',
    indexRel = `${pkgRel}/src/index.ts`,
    baselineKey = pkgRel,
    isLocale = false,
    isSubpath = false,
    requireExample = !isLocale && !isSubpath,
    maxChars = DEFAULT_MAX_EXAMPLE_CHARS,
    maxSummaryBytes = DEFAULT_MAX_SUMMARY_BYTES,
    maxExampleBytes = DEFAULT_MAX_EXAMPLE_BYTES,
    maxIntroBytes = DEFAULT_MAX_INTRO_BYTES,
    maxBehavioralGuaranteesBytes = DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES,
    maxAuthoredProseBytes = DEFAULT_MAX_AUTHORED_PROSE_BYTES,
    maxBehaviorBulletBytes = DEFAULT_MAX_BEHAVIOR_BULLET_BYTES,
    maxExportNoteBytes = DEFAULT_MAX_EXPORT_NOTE_BYTES,
    maxTopicBytes = DEFAULT_MAX_TOPIC_BYTES,
    sizeAllowlist = {},
    emDashAllowlist = {},
    baseline = {},
    exportResolver = null,
  } = options

  const problems = []
  const baselineEntry = isPlainObject(baseline[baselineKey]) ? baseline[baselineKey] : {}
  const useLegacyRootAllowlists = !isLocale && !isSubpath
  const moduleDoc = extractModuleJsDoc(text, indexRel)
  const exportNotes =
    options.exportNotes !== undefined
      ? options.exportNotes
      : extractExportNotesFromText(text, indexRel)

  if (!moduleDoc) {
    if (requireExample) {
      const hasNonModuleExample = /@example\b/.test(text)
      if (hasNonModuleExample) {
        problems.push(
          `${indexRel}: found @example outside a top-level @module JSDoc (method-level @example cannot masquerade as module usage; add a top-level /** ... @example ... @module */ block)`,
        )
      } else {
        problems.push(`${indexRel}: missing top-level @module JSDoc with an @example block`)
      }
    } else {
      for (const field of MODULE_ONLY_BASELINE_FIELDS) {
        if (Object.hasOwn(baselineEntry, field)) {
          problems.push(
            `${indexRel}: baseline bloat: no top-level @module JSDoc present; remove "${field}" for "${baselineKey}" from package-docs-baseline.json`,
          )
        }
      }
    }

    const { observedMaxExportNoteBytes, overBudgetExportNotes } = checkExportNotes(
      exportNotes,
      { indexRel, baselineKey, maxExportNoteBytes, baselineEntry },
      problems,
    )
    const computed =
      Object.keys(overBudgetExportNotes).length > 0 ? { exportNotes: overBudgetExportNotes } : null

    return {
      problems,
      hasModuleDoc: false,
      firstExampleChars: 0,
      firstExampleBytes: 0,
      summaryBytes: 0,
      introBytes: 0,
      behavioralGuaranteesBytes: 0,
      defaultAuthoredProseBytes: 0,
      maxBehaviorBulletBytes: 0,
      maxExportNoteBytes: observedMaxExportNoteBytes,
      exportNotes: overBudgetExportNotes,
      topics: {},
      emDashCount: 0,
      lang: null,
      computedBaselineEntry: computed,
    }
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

  if (useLegacyRootAllowlists) {
    const allowedEmDashes = emDashAllowlist[pkgRel]
    if (emDashCount > 0) {
      if (allowedEmDashes === undefined) {
        problems.push(
          `${indexRel}:${moduleDoc.commentStartLine}: found ${emDashCount} em-dash character(s) in module summary, @example, or @remarks (use periods, colons, commas, or parentheses instead)`,
        )
      } else if (emDashCount > allowedEmDashes) {
        problems.push(
          `${indexRel}:${moduleDoc.commentStartLine}: em-dash count grew from ${allowedEmDashes} to ${emDashCount} in module summary, @example, or @remarks`,
        )
      }
    } else if (allowedEmDashes !== undefined) {
      problems.push(
        `${indexRel}: allowlist bloat: 0 em-dashes remain, remove "${pkgRel}" from doc-emdash-allowlist.json`,
      )
    }
  } else {
    const allowedEmDashes = baselineEntry.emDashCount
    if (emDashCount > 0) {
      if (allowedEmDashes === undefined) {
        problems.push(
          `${indexRel}:${moduleDoc.commentStartLine}: found ${emDashCount} em-dash character(s) in module summary, @example, or @remarks (use periods, colons, commas, or parentheses instead)`,
        )
      } else if (emDashCount > allowedEmDashes) {
        problems.push(
          `${indexRel}:${moduleDoc.commentStartLine}: em-dash count grew from ${allowedEmDashes} to ${emDashCount} in module summary, @example, or @remarks`,
        )
      }
    } else if (allowedEmDashes !== undefined) {
      problems.push(
        `${indexRel}: baseline bloat: 0 em-dashes remain; remove "emDashCount" for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
  }

  let firstFence = null
  if (moduleDoc.examples.length === 0) {
    if (requireExample) {
      const hasNonModuleExample = /@example\b/.test(text)
      if (hasNonModuleExample) {
        problems.push(
          `${indexRel}: @module JSDoc has no @example (a method-level @example exists elsewhere in the file and does not count as module usage)`,
        )
      } else {
        problems.push(`${indexRel}: @module JSDoc is missing a module-level @example block`)
      }
    }
  } else {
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

        const importErrors = checkSelfPackageImports(
          fence.lang,
          fence.code,
          pkgName,
          exportResolver,
        )
        for (const err of importErrors) {
          problems.push(`${indexRel}:${ex.line}: ${label} (${fence.lang}) ${err}`)
        }
      }
    }
  }

  const hasValidFirstExample = Boolean(
    firstFence && !firstFence.empty && !firstFence.malformedFence,
  )
  const firstExampleChars = hasValidFirstExample ? firstFence.code.length : 0
  const firstExampleBytes = hasValidFirstExample ? utf8Bytes(firstFence.code) : 0

  if (hasValidFirstExample) {
    if (useLegacyRootAllowlists) {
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
    } else {
      checkBaselineMetric(
        {
          fileRel: indexRel,
          line: moduleDoc.examples[0].line,
          baselineKey,
          field: 'firstExampleChars',
          label: 'first @example',
          measured: firstExampleChars,
          limit: maxChars,
          cap: baselineEntry.firstExampleChars,
          unit: 'chars',
          fixHint: 'shorten it or move advanced usage to a second @example',
        },
        problems,
      )
    }

    checkBaselineMetric(
      {
        fileRel: indexRel,
        line: moduleDoc.examples[0].line,
        baselineKey,
        field: 'firstExampleBytes',
        label: 'first @example',
        measured: firstExampleBytes,
        limit: maxExampleBytes,
        cap: baselineEntry.firstExampleBytes,
        unit: 'UTF-8 bytes',
        fixHint: 'shorten it or move advanced usage to a second @example',
      },
      problems,
    )
  } else {
    if (!useLegacyRootAllowlists && baselineEntry.firstExampleChars !== undefined) {
      problems.push(
        `${indexRel}: baseline bloat: no valid first @example remains; remove "firstExampleChars" for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
    if (baselineEntry.firstExampleBytes !== undefined) {
      problems.push(
        `${indexRel}: baseline bloat: no valid first @example remains; remove "firstExampleBytes" for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
  }

  // 1. Module summary UTF-8 byte budget.
  const summaryBytes = utf8Bytes(moduleDoc.description)
  checkBaselineMetric(
    {
      fileRel: indexRel,
      line: moduleDoc.descriptionLine,
      baselineKey,
      field: 'summaryBytes',
      label: 'module summary',
      measured: summaryBytes,
      limit: maxSummaryBytes,
      cap: baselineEntry.summaryBytes,
      unit: 'UTF-8 bytes',
      fixHint: 'tighten the summary or move detail into named ### <Topic> sections under @remarks',
    },
    problems,
  )

  // 2. Default module intro UTF-8 byte budget (summary + first @example + untitled @remarks).
  const firstExampleRaw = moduleDoc.examples[0]?.raw ?? ''
  const { untitledIntro, topics } = splitRemarksTopics(moduleDoc.remarks)
  const defaultIntroText = [moduleDoc.description, firstExampleRaw, untitledIntro]
    .filter((part) => part.length > 0)
    .join('\n\n')
  const introBytes = utf8Bytes(defaultIntroText)
  checkBaselineMetric(
    {
      fileRel: indexRel,
      line: moduleDoc.commentStartLine,
      baselineKey,
      field: 'introBytes',
      label: 'default module intro (summary + first @example + untitled @remarks)',
      measured: introBytes,
      limit: maxIntroBytes,
      cap: baselineEntry.introBytes,
      unit: 'UTF-8 bytes',
      fixHint:
        'consolidate it or move specialized prose under named ### <Topic> headings in @remarks',
    },
    problems,
  )

  // 2b. Default behavioral guarantees combined, aggregate default authored prose, and individual behavior bullets.
  const guarantees = extractDefaultBehavioralGuarantees(moduleDoc)
  const behavioralGuaranteesBytes = guarantees.totalBytes
  const maxBehaviorBulletBytesObserved = guarantees.maxBulletBytes
  checkBaselineMetric(
    {
      fileRel: indexRel,
      line: guarantees.firstLine,
      baselineKey,
      field: 'behavioralGuaranteesBytes',
      label: 'default behavioral guarantees combined',
      measured: behavioralGuaranteesBytes,
      limit: maxBehavioralGuaranteesBytes,
      cap: baselineEntry.behavioralGuaranteesBytes,
      unit: 'UTF-8 bytes',
      fixHint:
        'consolidate Behavioral Guarantees / Key Contracts or move reference detail to a named ### <Topic> section',
    },
    problems,
  )

  if (maxBehaviorBulletBytesObserved > maxBehaviorBulletBytes) {
    const bulletCap = baselineEntry.maxBehaviorBulletBytes
    if (bulletCap === undefined) {
      for (const bullet of guarantees.bullets) {
        if (bullet.bytes > maxBehaviorBulletBytes) {
          problems.push(
            `${indexRel}:${bullet.line}: default behavior bullet is ${bullet.bytes} UTF-8 bytes (limit ${maxBehaviorBulletBytes} UTF-8 bytes); tighten the bullet or move detail into a named ### <Topic> section`,
          )
        }
      }
    } else if (maxBehaviorBulletBytesObserved > bulletCap) {
      for (const bullet of guarantees.bullets) {
        if (bullet.bytes > bulletCap) {
          problems.push(
            `${indexRel}:${bullet.line}: default behavior bullet grew from ${bulletCap} to ${bullet.bytes} UTF-8 bytes (limit ${maxBehaviorBulletBytes} UTF-8 bytes)`,
          )
        }
      }
    }
  } else if (baselineEntry.maxBehaviorBulletBytes !== undefined) {
    problems.push(
      `${indexRel}: baseline bloat: default behavior bullet max is now ${maxBehaviorBulletBytesObserved} UTF-8 bytes (<= ${maxBehaviorBulletBytes} UTF-8 bytes); remove "maxBehaviorBulletBytes" for "${baselineKey}" from package-docs-baseline.json`,
    )
  }

  const defaultGuaranteesTopicsText = topics
    .filter((topic) => isDefaultGuaranteesHeading(topic.name))
    .map((topic) => topic.text)
    .join('\n\n')
  const defaultAuthoredProseText = [
    moduleDoc.description,
    firstExampleRaw,
    untitledIntro,
    defaultGuaranteesTopicsText,
  ]
    .filter((part) => part.length > 0)
    .join('\n\n')
  const defaultAuthoredProseBytes = utf8Bytes(defaultAuthoredProseText)
  checkBaselineMetric(
    {
      fileRel: indexRel,
      line: moduleDoc.commentStartLine,
      baselineKey,
      field: 'defaultAuthoredProseBytes',
      label: 'aggregate default authored prose (including first @example)',
      measured: defaultAuthoredProseBytes,
      limit: maxAuthoredProseBytes,
      cap: baselineEntry.defaultAuthoredProseBytes,
      unit: 'UTF-8 bytes',
      fixHint:
        'trim summary, first @example, or default Behavioral Guarantees and move extended details into named ### <Topic> sections',
    },
    problems,
  )

  // 3. Exported declarations' authored JSDoc usage notes (excluding @example fences).
  const { observedMaxExportNoteBytes, overBudgetExportNotes } = checkExportNotes(
    exportNotes,
    { indexRel, baselineKey, maxExportNoteBytes, baselineEntry },
    problems,
  )

  // 4. Named ### <Topic> blocks inside @remarks.
  const baselineTopics = isPlainObject(baselineEntry.topics) ? baselineEntry.topics : {}
  const observedTopicsByKey = new Map()
  const overBudgetTopics = {}
  for (const topic of topics) {
    observedTopicsByKey.set(topic.key, topic)
    const topicCap = baselineTopics[topic.key]
    if (topic.bytes > maxTopicBytes) {
      overBudgetTopics[topic.key] = topic.bytes
      if (topicCap === undefined) {
        problems.push(
          `${indexRel}:${topic.line}: @remarks topic "### ${topic.name}" is ${topic.bytes} UTF-8 bytes (limit ${maxTopicBytes} UTF-8 bytes); tighten it or split specialized guidance into separate ### <Topic> sections`,
        )
      } else if (topic.bytes > topicCap) {
        problems.push(
          `${indexRel}:${topic.line}: @remarks topic "### ${topic.name}" grew from ${topicCap} to ${topic.bytes} UTF-8 bytes (limit ${maxTopicBytes} UTF-8 bytes)`,
        )
      }
    } else if (topicCap !== undefined) {
      problems.push(
        `${indexRel}:${topic.line}: baseline bloat: @remarks topic "### ${topic.name}" is now ${topic.bytes} UTF-8 bytes (<= ${maxTopicBytes} UTF-8 bytes); remove topic "${topic.key}" for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
  }
  for (const topicKey of Object.keys(baselineTopics)) {
    if (!observedTopicsByKey.has(topicKey)) {
      problems.push(
        `${indexRel}: baseline bloat: @remarks topic "${topicKey}" no longer exists; remove topic "${topicKey}" for "${baselineKey}" from package-docs-baseline.json`,
      )
    }
  }

  // Build minimal computed baseline entry containing only metrics currently above budget.
  const computed = {}
  if (summaryBytes > maxSummaryBytes) computed.summaryBytes = summaryBytes
  if (!useLegacyRootAllowlists && firstExampleChars > maxChars) {
    computed.firstExampleChars = firstExampleChars
  }
  if (firstExampleBytes > maxExampleBytes) computed.firstExampleBytes = firstExampleBytes
  if (introBytes > maxIntroBytes) computed.introBytes = introBytes
  if (behavioralGuaranteesBytes > maxBehavioralGuaranteesBytes) {
    computed.behavioralGuaranteesBytes = behavioralGuaranteesBytes
  }
  if (defaultAuthoredProseBytes > maxAuthoredProseBytes) {
    computed.defaultAuthoredProseBytes = defaultAuthoredProseBytes
  }
  if (maxBehaviorBulletBytesObserved > maxBehaviorBulletBytes) {
    computed.maxBehaviorBulletBytes = maxBehaviorBulletBytesObserved
  }
  if (Object.keys(overBudgetExportNotes).length > 0) {
    computed.exportNotes = overBudgetExportNotes
  }
  if (!useLegacyRootAllowlists && emDashCount > 0) {
    computed.emDashCount = emDashCount
  }
  const sortedTopicKeys = Object.keys(overBudgetTopics).sort()
  if (sortedTopicKeys.length > 0) {
    const sortedTopics = {}
    for (const k of sortedTopicKeys) sortedTopics[k] = overBudgetTopics[k]
    computed.topics = sortedTopics
  }

  return {
    problems,
    hasModuleDoc: true,
    firstExampleChars,
    firstExampleBytes,
    summaryBytes,
    introBytes,
    behavioralGuaranteesBytes,
    defaultAuthoredProseBytes,
    maxBehaviorBulletBytes: maxBehaviorBulletBytesObserved,
    maxExportNoteBytes: observedMaxExportNoteBytes,
    exportNotes: overBudgetExportNotes,
    topics: overBudgetTopics,
    emDashCount,
    lang: firstFence ? firstFence.lang : null,
    computedBaselineEntry: Object.keys(computed).length > 0 ? computed : null,
  }
}

/**
 * Loads a JSON allowlist/baseline file if present, returning an empty object if absent.
 *
 * @param filePath - Path to JSON file.
 * @returns Parsed JSON object.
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
 * Compares `package-docs-baseline.json` against its base-revision copy to enforce
 * strictly monotonic shrinking across entry keys, metric fields, and topic caps.
 *
 * @param label - Baseline filename for diagnostics.
 * @param current - Current parsed baseline object.
 * @param baseRaw - Raw JSON string at the base commit, or null if new file.
 * @param baseRef - Base revision label for diagnostics.
 * @returns List of monotonic growth violation messages.
 */
export function checkBaselineMonotonicity(label, current, baseRaw, baseRef) {
  if (baseRaw === null) return []
  let base
  try {
    base = JSON.parse(baseRaw)
  } catch (_error) {
    return [`${label}: base revision ${baseRef} contains malformed JSON`]
  }
  if (!isPlainObject(base)) {
    return [`${label}: base revision ${baseRef} must contain a JSON object`]
  }

  const baseUsesLegacyExportSchema =
    Object.values(base).some(
      (entry) => isPlainObject(entry) && Object.hasOwn(entry, 'maxExportNoteBytes'),
    ) &&
    !Object.values(current).some(
      (entry) => isPlainObject(entry) && Object.hasOwn(entry, 'maxExportNoteBytes'),
    )

  const baseUsesLegacyAggregateSchema =
    Object.values(base).some(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.introBytes === 'number' &&
        entry.introBytes > DEFAULT_MAX_AUTHORED_PROSE_BYTES,
    ) &&
    !Object.values(base).some(
      (entry) =>
        isPlainObject(entry) &&
        (Object.hasOwn(entry, 'behavioralGuaranteesBytes') ||
          Object.hasOwn(entry, 'defaultAuthoredProseBytes') ||
          Object.hasOwn(entry, 'maxBehaviorBulletBytes')),
    )

  const violations = []
  for (const [entryKey, curEntry] of Object.entries(current)) {
    if (!Object.hasOwn(base, entryKey)) {
      const isLegacySubpathExportMigration =
        baseUsesLegacyExportSchema &&
        entryKey.includes('#') &&
        isPlainObject(curEntry) &&
        Object.keys(curEntry).length === 1 &&
        Object.hasOwn(curEntry, 'exportNotes')
      if (isLegacySubpathExportMigration) continue
      const isLegacyAggregateMigration =
        baseUsesLegacyAggregateSchema &&
        isPlainObject(curEntry) &&
        Object.keys(curEntry).length > 0 &&
        Object.keys(curEntry).every((field) => AGGREGATE_BASELINE_FIELDS.has(field))
      if (isLegacyAggregateMigration) continue
      violations.push(
        `${label}: baseline growth vs ${baseRef}: added "${entryKey}"; baseline is strictly shrink-only, remediate instead of adding entries`,
      )
      continue
    }
    const baseEntry = base[entryKey]
    if (!isPlainObject(curEntry) || !isPlainObject(baseEntry)) continue

    for (const field of BASELINE_NUMERIC_FIELDS) {
      if (!Object.hasOwn(curEntry, field)) continue
      if (!Object.hasOwn(baseEntry, field)) {
        if (baseUsesLegacyAggregateSchema && AGGREGATE_BASELINE_FIELDS.has(field)) continue
        violations.push(
          `${label}: baseline growth vs ${baseRef}: added "${field}" (${JSON.stringify(curEntry[field])}) for "${entryKey}"`,
        )
      } else if (
        typeof curEntry[field] === 'number' &&
        typeof baseEntry[field] === 'number' &&
        curEntry[field] > baseEntry[field]
      ) {
        violations.push(
          `${label}: baseline growth vs ${baseRef}: "${entryKey}".${field} cap increased from ${baseEntry[field]} to ${curEntry[field]}`,
        )
      }
    }

    if (Object.hasOwn(curEntry, 'exportNotes') && isPlainObject(curEntry.exportNotes)) {
      const baseExportNotes = isPlainObject(baseEntry.exportNotes) ? baseEntry.exportNotes : null
      const legacyMaxCap =
        !baseExportNotes && typeof baseEntry.maxExportNoteBytes === 'number'
          ? baseEntry.maxExportNoteBytes
          : null
      for (const [exportName, curCap] of Object.entries(curEntry.exportNotes)) {
        if (baseExportNotes) {
          if (!Object.hasOwn(baseExportNotes, exportName)) {
            violations.push(
              `${label}: baseline growth vs ${baseRef}: added export note "${exportName}" (${JSON.stringify(curCap)}) for "${entryKey}"`,
            )
          } else if (
            typeof curCap === 'number' &&
            typeof baseExportNotes[exportName] === 'number' &&
            curCap > baseExportNotes[exportName]
          ) {
            violations.push(
              `${label}: baseline growth vs ${baseRef}: "${entryKey}".exportNotes["${exportName}"] cap increased from ${baseExportNotes[exportName]} to ${curCap}`,
            )
          }
        } else if (legacyMaxCap !== null) {
          if (typeof curCap === 'number' && curCap > legacyMaxCap) {
            violations.push(
              `${label}: baseline growth vs ${baseRef}: "${entryKey}".exportNotes["${exportName}"] cap (${curCap}) exceeds legacy maxExportNoteBytes (${legacyMaxCap})`,
            )
          }
        } else {
          violations.push(
            `${label}: baseline growth vs ${baseRef}: added export note "${exportName}" (${JSON.stringify(curCap)}) for "${entryKey}"`,
          )
        }
      }
    }

    if (Object.hasOwn(curEntry, 'topics') && isPlainObject(curEntry.topics)) {
      const baseTopics = isPlainObject(baseEntry.topics) ? baseEntry.topics : null
      for (const [topicKey, curCap] of Object.entries(curEntry.topics)) {
        if (!baseTopics || !Object.hasOwn(baseTopics, topicKey)) {
          violations.push(
            `${label}: baseline growth vs ${baseRef}: added topic "${topicKey}" (${JSON.stringify(curCap)}) for "${entryKey}"`,
          )
        } else if (
          typeof curCap === 'number' &&
          typeof baseTopics[topicKey] === 'number' &&
          curCap > baseTopics[topicKey]
        ) {
          violations.push(
            `${label}: baseline growth vs ${baseRef}: "${entryKey}".topics["${topicKey}"] cap increased from ${baseTopics[topicKey]} to ${curCap}`,
          )
        }
      }
    }
  }

  return violations
}

/**
 * Resolves the `mlcl/registry.json` path for reconciliation.
 *
 * When `requestedRegistry` is explicitly provided, missing files throw an error
 * (fail closed). When omitted, checks sibling workspace locations and returns
 * null if absent (so standalone `molecule` CI without `mlcl/` succeeds).
 *
 * @param rootDir - Repository root directory.
 * @param requestedRegistry - Explicit `--registry` path, `null`/`'none'`, or `undefined`.
 * @returns Absolute path to `registry.json`, or null.
 */
export function resolveRegistryPath(rootDir, requestedRegistry) {
  if (requestedRegistry === null || requestedRegistry === 'none') return null
  if (typeof requestedRegistry === 'string' && requestedRegistry.length > 0) {
    const abs = resolve(rootDir, requestedRegistry)
    if (!existsSync(abs)) {
      throw new Error(`--registry: file not found: ${abs}`)
    }
    return abs
  }
  const candidates = [
    resolve(rootDir, '..', 'molecule-workspace', 'mlcl', 'registry.json'),
    resolve(rootDir, '..', 'mlcl', 'registry.json'),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/**
 * Reconciles the discovered publishable workspace package set against
 * `mlcl/registry.json` (`packages` + `pendingPackages`).
 *
 * @param allPackages - Result of `discoverAllWorkspacePackages(rootDir)`.
 * @param registryPath - Absolute path to `registry.json`.
 * @returns List of reconciliation violation messages.
 */
export function reconcileWorkspaceWithRegistry(allPackages, registryPath) {
  let registry
  try {
    registry = JSON.parse(readFileSync(registryPath, 'utf8'))
  } catch (error) {
    return [
      `registry reconciliation: failed to parse ${registryPath} (${error instanceof Error ? error.message : String(error)})`,
    ]
  }
  if (!isPlainObject(registry) || !isPlainObject(registry.packages)) {
    return [`registry reconciliation: ${registryPath} is missing a valid "packages" object`]
  }

  const expected = new Map()
  for (const [name, entry] of Object.entries(registry.packages)) {
    if (
      isPlainObject(entry) &&
      typeof entry.language === 'string' &&
      entry.language !== 'typescript'
    ) {
      continue
    }
    expected.set(name, {
      path: isPlainObject(entry) && typeof entry.path === 'string' ? entry.path : undefined,
      source: 'packages',
    })
  }

  if (Array.isArray(registry.pendingPackages)) {
    for (const item of registry.pendingPackages) {
      if (typeof item === 'string' && item.trim().length > 0) {
        expected.set(item, { path: undefined, source: 'pendingPackages' })
      } else if (
        isPlainObject(item) &&
        typeof item.name === 'string' &&
        item.name.trim().length > 0
      ) {
        if (typeof item.language === 'string' && item.language !== 'typescript') continue
        expected.set(item.name, {
          path: typeof item.path === 'string' ? item.path : undefined,
          source: 'pendingPackages',
        })
      }
    }
  } else if (isPlainObject(registry.pendingPackages)) {
    for (const [name, entry] of Object.entries(registry.pendingPackages)) {
      if (
        isPlainObject(entry) &&
        typeof entry.language === 'string' &&
        entry.language !== 'typescript'
      ) {
        continue
      }
      expected.set(name, {
        path: isPlainObject(entry) && typeof entry.path === 'string' ? entry.path : undefined,
        source: 'pendingPackages',
      })
    }
  }

  const problems = []
  const publishable = allPackages.filter((pkg) => !pkg.isPrivate)
  const diskByName = new Map()

  for (const pkg of publishable) {
    if (!pkg.pkgName) continue
    if (diskByName.has(pkg.pkgName)) {
      problems.push(
        `registry reconciliation: duplicate publishable package name "${pkg.pkgName}" at "${diskByName.get(pkg.pkgName)}" and "${pkg.pkgRel}"`,
      )
      continue
    }
    diskByName.set(pkg.pkgName, pkg.pkgRel)

    const regEntry = expected.get(pkg.pkgName)
    if (!regEntry) {
      problems.push(
        `registry reconciliation: publishable package "${pkg.pkgName}" (${pkg.pkgRel}) is missing from registry.json (packages/pendingPackages)`,
      )
    } else if (regEntry.path && regEntry.path !== pkg.pkgRel) {
      problems.push(
        `registry reconciliation: "${pkg.pkgName}" path mismatch (registry: "${regEntry.path}", disk: "${pkg.pkgRel}")`,
      )
    }
  }

  for (const [name, regEntry] of expected.entries()) {
    if (!diskByName.has(name)) {
      problems.push(
        `registry reconciliation: ${regEntry.source} entry "${name}" has no matching publishable package under packages/`,
      )
    }
  }

  return problems
}

/**
 * Validates the structure and thresholds of `package-docs-baseline.json`.
 *
 * @param baseline - Parsed baseline object.
 * @param context - Validation context (limits, active key sets, fullScan flag).
 * @returns List of validation violation messages.
 */
function validateBaselineEntries(baseline, context) {
  const {
    fullScan,
    nonLocaleRootKeys,
    activeBaselineKeys,
    maxChars,
    maxSummaryBytes,
    maxExampleBytes,
    maxIntroBytes,
    maxBehavioralGuaranteesBytes,
    maxAuthoredProseBytes,
    maxBehaviorBulletBytes,
    maxExportNoteBytes,
    maxTopicBytes,
  } = context

  const problems = []
  if (!isPlainObject(baseline)) {
    return ['package-docs-baseline.json: root must be a JSON object']
  }

  const thresholds = {
    summaryBytes: maxSummaryBytes,
    firstExampleChars: maxChars,
    firstExampleBytes: maxExampleBytes,
    introBytes: maxIntroBytes,
    behavioralGuaranteesBytes: maxBehavioralGuaranteesBytes,
    defaultAuthoredProseBytes: maxAuthoredProseBytes,
    maxBehaviorBulletBytes,
    emDashCount: 0,
  }

  for (const [entryKey, entry] of Object.entries(baseline)) {
    if (!isPlainObject(entry) || Object.keys(entry).length === 0) {
      problems.push(
        `package-docs-baseline.json: invalid entry "${entryKey}": must be a non-empty JSON object`,
      )
      continue
    }
    if (fullScan && !activeBaselineKeys.has(entryKey)) {
      problems.push(
        `package-docs-baseline.json: stale entry "${entryKey}" does not match any active package or subpath entry point`,
      )
      continue
    }

    const isRootNonLocale = nonLocaleRootKeys.has(entryKey)
    for (const [field, value] of Object.entries(entry)) {
      if (!ALLOWED_BASELINE_FIELDS.has(field)) {
        problems.push(`package-docs-baseline.json: unknown field "${field}" in entry "${entryKey}"`)
        continue
      }
      if (isRootNonLocale && ROOT_NON_LOCALE_FORBIDDEN_BASELINE_FIELDS.has(field)) {
        const legacyFile =
          field === 'emDashCount'
            ? 'doc-emdash-allowlist.json'
            : 'doc-quickstart-size-allowlist.json'
        problems.push(
          `package-docs-baseline.json: invalid field "${field}" on root non-locale entry "${entryKey}" (governed by ${legacyFile})`,
        )
        continue
      }
      if (field === 'exportNotes') {
        if (!isPlainObject(value) || Object.keys(value).length === 0) {
          problems.push(
            `package-docs-baseline.json: invalid "exportNotes" in entry "${entryKey}" (must be a non-empty object)`,
          )
          continue
        }
        for (const [exportName, noteCap] of Object.entries(value)) {
          if (
            typeof noteCap !== 'number' ||
            !Number.isInteger(noteCap) ||
            noteCap <= maxExportNoteBytes
          ) {
            problems.push(
              `package-docs-baseline.json: invalid export note cap "${entryKey}".exportNotes["${exportName}"]: ${JSON.stringify(noteCap)} (must be an integer > ${maxExportNoteBytes})`,
            )
          }
        }
        continue
      }
      if (field === 'topics') {
        if (!isPlainObject(value) || Object.keys(value).length === 0) {
          problems.push(
            `package-docs-baseline.json: invalid "topics" in entry "${entryKey}" (must be a non-empty object)`,
          )
          continue
        }
        for (const [topicKey, topicCap] of Object.entries(value)) {
          if (
            typeof topicCap !== 'number' ||
            !Number.isInteger(topicCap) ||
            topicCap <= maxTopicBytes
          ) {
            problems.push(
              `package-docs-baseline.json: invalid topic cap "${entryKey}".topics["${topicKey}"]: ${JSON.stringify(topicCap)} (must be an integer > ${maxTopicBytes})`,
            )
          }
        }
        continue
      }
      const threshold = thresholds[field]
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= threshold) {
        problems.push(
          `package-docs-baseline.json: invalid entry "${entryKey}".${field}: ${JSON.stringify(value)} (must be an integer > ${threshold}; remove entries <= ${threshold})`,
        )
      }
    }
  }

  return problems
}

/**
 * Runs the package documentation quality gate over a root directory or explicit file list.
 *
 * @param options - Gate configuration options.
 * @returns Check summary with problems, counts, and computed baseline.
 */
export function checkPackageDocsQuality(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const gitRootDir = options.gitRootDir ?? process.env.MOL_INDEX_REPO ?? rootDir
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXAMPLE_CHARS
  const maxSummaryBytes = options.maxSummaryBytes ?? DEFAULT_MAX_SUMMARY_BYTES
  const maxExampleBytes = options.maxExampleBytes ?? DEFAULT_MAX_EXAMPLE_BYTES
  const maxIntroBytes = options.maxIntroBytes ?? DEFAULT_MAX_INTRO_BYTES
  const maxBehavioralGuaranteesBytes =
    options.maxBehavioralGuaranteesBytes ?? DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES
  const maxAuthoredProseBytes = options.maxAuthoredProseBytes ?? DEFAULT_MAX_AUTHORED_PROSE_BYTES
  const maxBehaviorBulletBytes = options.maxBehaviorBulletBytes ?? DEFAULT_MAX_BEHAVIOR_BULLET_BYTES
  const maxExportNoteBytes = options.maxExportNoteBytes ?? DEFAULT_MAX_EXPORT_NOTE_BYTES
  const maxTopicBytes = options.maxTopicBytes ?? DEFAULT_MAX_TOPIC_BYTES
  const sizeAllowlistPath =
    options.sizeAllowlistPath ?? join(rootDir, 'scripts', 'doc-quickstart-size-allowlist.json')
  const emDashAllowlistPath =
    options.emDashAllowlistPath ?? join(rootDir, 'scripts', 'doc-emdash-allowlist.json')
  const baselinePath =
    options.baselinePath ?? join(rootDir, 'scripts', 'package-docs-baseline.json')
  const targets = options.targets ?? []
  const fullScan = targets.length === 0

  const sizeAllowlist = loadAllowlist(sizeAllowlistPath)
  const emDashAllowlist = loadAllowlist(emDashAllowlistPath)
  const baseline = loadAllowlist(baselinePath)

  const allWorkspacePackages = fullScan ? discoverAllWorkspacePackages(rootDir) : []
  const targetedPackages = fullScan
    ? []
    : resolveTargetPackages(rootDir, targets, { includeLocales: true })

  const packages = fullScan
    ? allWorkspacePackages.filter((pkg) => !pkg.isLocale && !(pkg.missingIndex && pkg.isPrivate))
    : targetedPackages.filter((pkg) => !pkg.isLocale)
  const localePackages = fullScan
    ? allWorkspacePackages.filter((pkg) => pkg.isLocale && !(pkg.missingIndex && pkg.isPrivate))
    : targetedPackages.filter((pkg) => pkg.isLocale)

  const problems = []

  if (packages.length === 0 && localePackages.length === 0) {
    return {
      filesChecked: 0,
      localePackagesChecked: 0,
      subpathsChecked: 0,
      registryReconciled: false,
      problems: [
        'check-package-docs-quality: found 0 non-locale package src/index.ts files to check',
      ],
      sizeAllowlistCount: Object.keys(sizeAllowlist).length,
      emDashAllowlistCount: Object.keys(emDashAllowlist).length,
      baselineCount: Object.keys(baseline).length,
      computedBaseline: {},
    }
  }

  // Resolve registry path early so explicit missing --registry fails closed even on targeted runs.
  const registryPath = resolveRegistryPath(rootDir, options.registryPath)
  let registryReconciled = false
  if (fullScan && registryPath) {
    problems.push(...reconcileWorkspaceWithRegistry(allWorkspacePackages, registryPath))
    registryReconciled = true
  }

  // Enforce monotonic shrinking against git base commit when available.
  const base = resolveBaseReader(gitRootDir, options.baseRef, options.env ?? process.env)
  if (base) {
    const sizeRel = toPosix(relative(rootDir, sizeAllowlistPath))
    const emDashRel = toPosix(relative(rootDir, emDashAllowlistPath))
    const baselineRel = toPosix(relative(rootDir, baselinePath))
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
    if (!baselineRel.startsWith('..')) {
      problems.push(
        ...checkBaselineMonotonicity(
          'package-docs-baseline.json',
          baseline,
          base.reader(baselineRel),
          base.ref,
        ),
      )
    }
  }

  // Validate legacy allowlist entries themselves for bloat or stale keys.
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
  const activeBaselineKeys = new Set()
  const computedBaseline = {}
  let subpathsChecked = 0

  for (const pkg of packages) {
    activeBaselineKeys.add(pkg.pkgRel)
    if (pkg.manifestError) {
      problems.push(pkg.manifestError)
    }
    if (pkg.missingIndex) {
      problems.push(`${pkg.pkgRel}: missing src/index.ts`)
      continue
    }
    const pkgAbs = join(rootDir, pkg.pkgRel)
    const indexAbs = join(rootDir, pkg.indexRel)
    const text = readFileSync(indexAbs, 'utf8')
    const exportNotes = collectPackageExportNotes(indexAbs, rootDir, pkgAbs)
    const analysis = analyzePackageIndex(text, {
      pkgRel: pkg.pkgRel,
      pkgName: pkg.pkgName,
      indexRel: pkg.indexRel,
      baselineKey: pkg.pkgRel,
      isLocale: false,
      isSubpath: false,
      requireExample: true,
      maxChars,
      maxSummaryBytes,
      maxExampleBytes,
      maxIntroBytes,
      maxBehavioralGuaranteesBytes,
      maxAuthoredProseBytes,
      maxBehaviorBulletBytes,
      maxExportNoteBytes,
      maxTopicBytes,
      sizeAllowlist,
      emDashAllowlist,
      baseline,
      exportResolver,
      exportNotes,
    })
    problems.push(...analysis.problems)
    if (analysis.computedBaselineEntry) {
      computedBaseline[pkg.pkgRel] = analysis.computedBaselineEntry
    }

    // Inspect all concrete subpath entry points (checking module JSDoc when
    // present, and always checking exported declaration usage notes).
    for (const subpath of discoverPackageSubpathEntries(rootDir, pkg)) {
      const subText = readFileSync(subpath.sourceAbs, 'utf8')
      activeBaselineKeys.add(subpath.baselineKey)
      subpathsChecked += 1
      const subExportNotes = collectPackageExportNotes(subpath.sourceAbs, rootDir, pkgAbs)
      const subAnalysis = analyzePackageIndex(subText, {
        pkgRel: pkg.pkgRel,
        pkgName: pkg.pkgName,
        indexRel: subpath.sourceRel,
        baselineKey: subpath.baselineKey,
        isLocale: false,
        isSubpath: true,
        requireExample: false,
        maxChars,
        maxSummaryBytes,
        maxExampleBytes,
        maxIntroBytes,
        maxBehavioralGuaranteesBytes,
        maxAuthoredProseBytes,
        maxBehaviorBulletBytes,
        maxExportNoteBytes,
        maxTopicBytes,
        sizeAllowlist,
        emDashAllowlist,
        baseline,
        exportResolver,
        exportNotes: subExportNotes,
      })
      problems.push(...subAnalysis.problems)
      if (subAnalysis.computedBaselineEntry) {
        computedBaseline[subpath.baselineKey] = subAnalysis.computedBaselineEntry
      }
    }
  }

  for (const pkg of localePackages) {
    activeBaselineKeys.add(pkg.pkgRel)
    if (pkg.manifestError) {
      problems.push(pkg.manifestError)
    }
    if (pkg.missingIndex) {
      problems.push(`${pkg.pkgRel}: missing src/index.ts`)
      continue
    }
    const pkgAbs = join(rootDir, pkg.pkgRel)
    const indexAbs = join(rootDir, pkg.indexRel)
    const text = readFileSync(indexAbs, 'utf8')
    const exportNotes = collectPackageExportNotes(indexAbs, rootDir, pkgAbs)
    const analysis = analyzePackageIndex(text, {
      pkgRel: pkg.pkgRel,
      pkgName: pkg.pkgName,
      indexRel: pkg.indexRel,
      baselineKey: pkg.pkgRel,
      isLocale: true,
      isSubpath: false,
      requireExample: false,
      maxChars,
      maxSummaryBytes,
      maxExampleBytes,
      maxIntroBytes,
      maxBehavioralGuaranteesBytes,
      maxAuthoredProseBytes,
      maxBehaviorBulletBytes,
      maxExportNoteBytes,
      maxTopicBytes,
      sizeAllowlist,
      emDashAllowlist,
      baseline,
      exportResolver,
      exportNotes,
    })
    problems.push(...analysis.problems)
    if (analysis.computedBaselineEntry) {
      computedBaseline[pkg.pkgRel] = analysis.computedBaselineEntry
    }
  }

  problems.push(
    ...validateBaselineEntries(baseline, {
      fullScan,
      nonLocaleRootKeys: packageSet,
      activeBaselineKeys,
      maxChars,
      maxSummaryBytes,
      maxExampleBytes,
      maxIntroBytes,
      maxBehavioralGuaranteesBytes,
      maxAuthoredProseBytes,
      maxBehaviorBulletBytes,
      maxExportNoteBytes,
      maxTopicBytes,
    }),
  )

  const sortedComputedBaseline = {}
  for (const key of Object.keys(computedBaseline).sort()) {
    sortedComputedBaseline[key] = computedBaseline[key]
  }

  return {
    filesChecked: packages.length,
    localePackagesChecked: localePackages.length,
    subpathsChecked,
    registryReconciled,
    problems,
    sizeAllowlistCount: Object.keys(sizeAllowlist).length,
    emDashAllowlistCount: Object.keys(emDashAllowlist).length,
    baselineCount: Object.keys(baseline).length,
    computedBaseline: sortedComputedBaseline,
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
  let writeBaseline = false
  let rootDir = DEFAULT_ROOT
  let sizeAllowlistPath
  let emDashAllowlistPath
  let baselinePath
  let registryPath
  let baseRef
  let maxChars = DEFAULT_MAX_EXAMPLE_CHARS
  let maxSummaryBytes = DEFAULT_MAX_SUMMARY_BYTES
  let maxExampleBytes = DEFAULT_MAX_EXAMPLE_BYTES
  let maxIntroBytes = DEFAULT_MAX_INTRO_BYTES
  let maxBehavioralGuaranteesBytes = DEFAULT_MAX_BEHAVIORAL_GUARANTEES_BYTES
  let maxAuthoredProseBytes = DEFAULT_MAX_AUTHORED_PROSE_BYTES
  let maxBehaviorBulletBytes = DEFAULT_MAX_BEHAVIOR_BULLET_BYTES
  let maxExportNoteBytes = DEFAULT_MAX_EXPORT_NOTE_BYTES
  let maxTopicBytes = DEFAULT_MAX_TOPIC_BYTES
  const targets = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') {
      check = true
    } else if (arg === '--write-baseline') {
      writeBaseline = true
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = resolve(argv[++i])
    } else if (arg === '--allowlist' && argv[i + 1]) {
      sizeAllowlistPath = resolve(argv[++i])
    } else if (arg === '--emdash-allowlist' && argv[i + 1]) {
      emDashAllowlistPath = resolve(argv[++i])
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = resolve(argv[++i])
    } else if (arg.startsWith('--baseline=')) {
      baselinePath = resolve(arg.slice('--baseline='.length))
    } else if (arg === '--registry' && argv[i + 1]) {
      registryPath = argv[++i]
    } else if (arg.startsWith('--registry=')) {
      registryPath = arg.slice('--registry='.length)
    } else if (arg === '--base' && argv[i + 1]) {
      baseRef = argv[++i]
    } else if (arg.startsWith('--base=')) {
      baseRef = arg.slice('--base='.length)
    } else if (arg === '--max-chars' && argv[i + 1]) {
      maxChars = Number(argv[++i])
    } else if (arg === '--max-summary-bytes' && argv[i + 1]) {
      maxSummaryBytes = Number(argv[++i])
    } else if (arg === '--max-example-bytes' && argv[i + 1]) {
      maxExampleBytes = Number(argv[++i])
    } else if (arg === '--max-intro-bytes' && argv[i + 1]) {
      maxIntroBytes = Number(argv[++i])
    } else if (arg === '--max-behavioral-guarantees-bytes' && argv[i + 1]) {
      maxBehavioralGuaranteesBytes = Number(argv[++i])
    } else if (arg === '--max-authored-prose-bytes' && argv[i + 1]) {
      maxAuthoredProseBytes = Number(argv[++i])
    } else if (arg === '--max-behavior-bullet-bytes' && argv[i + 1]) {
      maxBehaviorBulletBytes = Number(argv[++i])
    } else if (arg === '--max-export-note-bytes' && argv[i + 1]) {
      maxExportNoteBytes = Number(argv[++i])
    } else if (arg === '--max-topic-bytes' && argv[i + 1]) {
      maxTopicBytes = Number(argv[++i])
    } else if (!arg.startsWith('--')) {
      targets.push(arg)
    }
  }

  if (writeBaseline && targets.length > 0) {
    console.error('FAIL: --write-baseline requires a full scan (do not pass target paths)')
    return 1
  }

  const effectiveBaselinePath =
    baselinePath ?? join(rootDir, 'scripts', 'package-docs-baseline.json')

  let result
  try {
    result = checkPackageDocsQuality({
      rootDir,
      maxChars,
      maxSummaryBytes,
      maxExampleBytes,
      maxIntroBytes,
      maxBehavioralGuaranteesBytes,
      maxAuthoredProseBytes,
      maxBehaviorBulletBytes,
      maxExportNoteBytes,
      maxTopicBytes,
      sizeAllowlistPath,
      emDashAllowlistPath,
      baselinePath: effectiveBaselinePath,
      registryPath,
      baseRef: writeBaseline ? null : baseRef,
      targets,
    })
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  if (result.filesChecked === 0 && result.localePackagesChecked === 0) {
    console.error(`FAIL: ${result.problems[0]}`)
    return 1
  }

  if (writeBaseline) {
    writeFileSync(effectiveBaselinePath, JSON.stringify(result.computedBaseline, null, 2) + '\n')
    console.log(
      `Wrote ${effectiveBaselinePath} (${Object.keys(result.computedBaseline).length} baselined entry point(s) across ${result.filesChecked} package(s), ${result.localePackagesChecked} locale package(s), ${result.subpathsChecked} subpath(s))`,
    )
    return 0
  }

  if (result.problems.length === 0) {
    console.log(
      `OK: package docs quality passed (${result.filesChecked} package(s), ${result.localePackagesChecked} locale package(s), ${result.subpathsChecked} subpath(s), size allowlist: ${result.sizeAllowlistCount}, em-dash allowlist: ${result.emDashAllowlistCount}, baseline: ${result.baselineCount}${result.registryReconciled ? ', registry reconciled' : ''})`,
    )
    return 0
  }

  console.error(
    `FAIL: ${result.problems.length} package doc quality issue(s) across ${result.filesChecked} package(s) and ${result.localePackagesChecked} locale package(s):`,
  )
  for (const problem of result.problems) {
    console.error(`  - ${problem}`)
  }
  if (!check) {
    console.error('Run with --check in CI; fix each reported source file before committing.')
  }
  return 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(runCli(process.argv.slice(2)))
}
