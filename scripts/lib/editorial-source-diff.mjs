/**
 * Fail-closed, compiler-derived detector for pure editorial-only top-level
 * module JSDoc diffs.
 *
 * Uses TypeScript's own comment scanner (`ts.getLeadingCommentRanges`) and
 * JSDoc AST tag parser (`ts.getJSDocTags`) with a positive allowlist:
 * 1. Both revisions exist (never added or deleted), are JS/TS files, and parse
 *    cleanly with TypeScript.
 * 2. Only the file's leading top-level `/** ... *\/` module JSDoc block
 *    (identified by `ts.getLeadingCommentRanges(text, 0)`) may differ.
 *    - When editing an existing leading JSDoc block, EVERY byte before
 *      `range.pos` AND EVERY byte after `range.end` MUST be strictly
 *      byte-for-byte identical (zero leading whitespace or post-comment
 *      newline changes).
 *    - When inserting a brand-new leading `@module` JSDoc block into a file
 *      that previously had ZERO leading comments (including zero `/**\/`,
 *      `//`, or `///` comments) and ZERO leading whitespace, the inserted
 *      block must start right after any preserved BOM and be followed by a
 *      single separator (`\n\n` or CRLF equivalent; `\n` allowed only before
 *      an import/re-export) plus the exact byte-identical original file body.
 * 3. Inside the leading module docblock (BOTH old when present, and new):
 *    - Zero compiler/bundler/JSX/visibility/type directives or tags anywhere
 *      in the raw comment text (INCLUDING inside markdown code fences, since
 *      TypeScript's `stripInternal` and JSDoc parser inspect fenced text too).
 *    - Every compiler-parsed non-unknown JSDoc tag (`ts.getJSDocTags`) and
 *      every prose JSDoc tag outside code fences MUST belong to the positive
 *      editorial allowlist: `@module`, `@packageDocumentation`, `@example`,
 *      `@remarks`, `@e2e`, `@see`, `@link`.
 *    - The new docblock MUST explicitly declare `@module` or
 *      `@packageDocumentation` (untagged comments are NEVER exempt).
 *    - If an existing leading docblock lacked `@module`/`@packageDocumentation`
 *      and the edit adds it, the first statement of the old file MUST be an
 *      import or re-export declaration (never a value/type declaration whose
 *      attached API JSDoc is being repurposed).
 *
 * Any ambiguity, parse error, non-JS/TS file, or missing compiler fails closed (`false`).
 *
 * @module
 */
import { createRequire } from 'node:module'

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/i
const ALLOWED_MODULE_TAGS = new Set([
  'module',
  'packagedocumentation',
  'example',
  'remarks',
  'e2e',
  'see',
  'link',
])
// Checked against the ENTIRE raw comment (including inside markdown code fences
// and string literals) because TypeScript directives, bundler pragmas, and
// `stripInternal` (`/@internal\b/`) take effect even inside fenced blocks or quotes.
const RAW_FORBIDDEN_DIRECTIVE_OR_TAG_RE =
  /\/\/\/|@internal\b|@ts-(?:ignore|expect-error|nocheck|check)\b|@jsx[a-z]*\b|[@#]__(?:PURE|NO_SIDE_EFFECTS)__|@vite-ignore\b|webpack[A-Z]\w*|eslint(?:-disable|-enable)?\b|(?:istanbul|c8|v8)\s+ignore\b|(?:^|[\s({*'"`])@(?:deprecated|alpha|beta|public|private|protected|sealed|virtual|override|readonly|type|typedef|template|param|returns?|callback|satisfies|augments|extends|implements|import|overload|enum|this|class|constructor|throws)\b(?!\/)/im

const SEMANTIC_UNKNOWN_TAGS = new Set([
  'internal',
  'deprecated',
  'alpha',
  'beta',
  'public',
  'private',
  'protected',
  'sealed',
  'virtual',
  'override',
  'readonly',
  'type',
  'typedef',
  'template',
  'param',
  'return',
  'returns',
  'callback',
  'satisfies',
  'augments',
  'extends',
  'implements',
  'import',
  'overload',
  'enum',
  'this',
  'class',
  'constructor',
  'throws',
  'experimental',
  'defaultvalue',
])

let cachedTs

/**
 * Lazily load the TypeScript compiler, returning null on failure.
 *
 * @returns The TypeScript module, or null if unavailable.
 */
function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs
  try {
    const req = createRequire(import.meta.url)
    const mod = req('typescript')
    cachedTs = mod && typeof mod.createSourceFile === 'function' ? mod : null
  } catch (_error) {
    // Fail closed when TypeScript is unavailable.
    cachedTs = null
  }
  return cachedTs
}

/**
 * Map a JS/TS file path extension to its TypeScript ScriptKind.
 *
 * @param ts - TypeScript compiler module.
 * @param filePath - Relative or absolute source file path.
 * @returns The matching TypeScript ScriptKind enum value.
 */
function scriptKindFor(ts, filePath) {
  const lower = String(filePath).toLowerCase()
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return ts.ScriptKind.JS
  }
  return ts.ScriptKind.TS
}

/**
 * Extract the leading top-level `/** ... *\/` JSDoc range using TypeScript's
 * own comment scanner (`ts.getLeadingCommentRanges`). Never uses hand-rolled
 * `indexOf('*\/')`, so empty comments like `/**\/` stop at offset 4 and never
 * swallow subsequent code.
 *
 * @param ts - TypeScript compiler module.
 * @param text - Full source text.
 * @returns Leading ranges plus the first range if it is a genuine `/** ... *\/` docblock.
 */
function extractLeadingJsDocRange(ts, text) {
  const bomLen = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const ranges = ts.getLeadingCommentRanges(text, bomLen) ?? []
  if (ranges.length === 0) return { bomLen, ranges, block: null }
  const first = ranges[0]
  if (first.kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
    return { bomLen, ranges, block: null }
  }
  const raw = text.slice(first.pos, first.end)
  // Must be a genuine JSDoc comment (`/** ... */`, length >= 5 so `/**/` is rejected,
  // and not a decorative `/***` banner).
  if (raw.length < 5 || !raw.startsWith('/**') || raw.startsWith('/***') || !raw.endsWith('*/')) {
    return { bomLen, ranges, block: null }
  }
  return {
    bomLen,
    ranges,
    block: { pos: first.pos, end: first.end, raw },
  }
}

/**
 * Strip fenced code blocks and inline backtick code spans from JSDoc comment
 * text for prose-only unknown-tag checking (after raw-text and compiler-AST
 * checks have already validated all directives and semantic tags everywhere).
 *
 * @param rawBlock - Raw `/** ... *\/` comment text.
 * @returns Cleaned JSDoc prose lines outside code fences/backticks.
 */
function stripJsDocCodeSpans(rawBlock) {
  const inner = rawBlock.replace(/^\/\*\*/, '').replace(/\*\/$/, '')
  const lines = inner.split(/\r?\n/).map((line) => line.replace(/^\s*\*\s?/, ''))
  const kept = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    kept.push(line.replace(/`[^`]*`/g, ' '))
  }
  return kept.join('\n')
}

/**
 * Validate a leading JSDoc block using BOTH raw-text directive/visibility checks
 * (covering fenced code too) AND TypeScript's own JSDoc tag AST parser.
 *
 * @param ts - TypeScript compiler module.
 * @param kind - TypeScript ScriptKind.
 * @param filePath - File path for SourceFile parsing.
 * @param rawBlock - Raw `/** ... *\/` comment text.
 * @returns Validity and whether `@module` / `@packageDocumentation` is declared.
 */
function inspectEditorialModuleDocBlock(ts, kind, filePath, rawBlock) {
  if (RAW_FORBIDDEN_DIRECTIVE_OR_TAG_RE.test(rawBlock)) {
    return { ok: false, hasModuleTag: false }
  }

  // Compiler-derived JSDoc AST inspection: parse the comment attached to a
  // synthetic export statement so TypeScript parses every JSDoc tag identically
  // to real compilation.
  const synth = ts.createSourceFile(
    filePath,
    `${rawBlock}\nexport {};\n`,
    ts.ScriptTarget.Latest,
    true,
    kind,
  )
  if ((synth.parseDiagnostics?.length ?? 0) > 0 || synth.statements.length !== 1) {
    return { ok: false, hasModuleTag: false }
  }
  const compilerTags = ts.getJSDocTags(synth.statements[0])
  for (const tag of compilerTags) {
    const name = String(tag.tagName?.text ?? '').toLowerCase()
    if (!name) return { ok: false, hasModuleTag: false }
    if (tag.kind !== ts.SyntaxKind.JSDocTag) {
      if (!ALLOWED_MODULE_TAGS.has(name)) return { ok: false, hasModuleTag: false }
    } else if (SEMANTIC_UNKNOWN_TAGS.has(name)) {
      return { ok: false, hasModuleTag: false }
    }
  }

  // Positive prose tag allowlist outside markdown code fences/inline backticks.
  const prose = stripJsDocCodeSpans(rawBlock)
  let hasModuleTag = false
  for (const m of prose.matchAll(/(?:^|[\s({])@([A-Za-z][A-Za-z0-9_-]*)\b(?!\/)/g)) {
    const tag = m[1].toLowerCase()
    if (!ALLOWED_MODULE_TAGS.has(tag)) return { ok: false, hasModuleTag: false }
    if (tag === 'module' || tag === 'packagedocumentation') hasModuleTag = true
  }
  return { ok: true, hasModuleTag }
}

/**
 * Whether the first statement in `sf` is a pure module import or re-export.
 *
 * @param ts - TypeScript compiler module.
 * @param sf - Parsed SourceFile.
 * @returns True if the file starts with an import or re-export statement.
 */
function firstStatementIsImportOrReexport(ts, sf) {
  const first = sf.statements[0]
  if (!first) return true
  if (ts.isImportDeclaration(first)) return true
  if (ts.isExportDeclaration(first)) return true
  return false
}

/**
 * Return true ONLY when `oldText -> newText` is proven to edit strictly the
 * file's leading top-level `@module` editorial JSDoc block while leaving EVERY
 * byte of code, whitespace, directives, types, and declaration-attached JSDoc
 * outside that block 100% unchanged.
 *
 * @param oldText - Previous file contents, or null if added.
 * @param newText - Updated file contents, or null if deleted.
 * @param filePath - Relative or absolute source file path.
 * @returns Whether the change is strictly editorial-only.
 */
export function isEditorialOnlySourceDiff(oldText, newText, filePath) {
  if (typeof oldText !== 'string' || typeof newText !== 'string') return false
  if (!JS_TS_EXT_RE.test(filePath)) return false
  if (oldText === newText) return true

  const ts = loadTypeScript()
  if (!ts) return false

  try {
    const kind = scriptKindFor(ts, filePath)
    const oldSf = ts.createSourceFile(filePath, oldText, ts.ScriptTarget.Latest, true, kind)
    const newSf = ts.createSourceFile(filePath, newText, ts.ScriptTarget.Latest, true, kind)
    if ((oldSf.parseDiagnostics?.length ?? 0) > 0 || (newSf.parseDiagnostics?.length ?? 0) > 0) {
      return false
    }

    const oldLead = extractLeadingJsDocRange(ts, oldText)
    const newLead = extractLeadingJsDocRange(ts, newText)
    if (!newLead.block) return false

    if (oldLead.block) {
      // Editing an existing leading JSDoc block: BOTH exact prefix AND exact
      // suffix must be byte-for-byte identical (zero leading whitespace or
      // post-comment newline changes).
      if (oldText.slice(0, oldLead.block.pos) !== newText.slice(0, newLead.block.pos)) {
        return false
      }
      if (oldText.slice(oldLead.block.end) !== newText.slice(newLead.block.end)) {
        return false
      }
    } else {
      // Inserting a brand-new leading @module JSDoc block: the old file must
      // have had ZERO leading comments (no `/**/`, `//`, `///`, etc.) and ZERO
      // leading whitespace after any preserved BOM.
      if (oldLead.ranges.length > 0) return false
      if (oldLead.bomLen !== newLead.bomLen) return false
      if (newLead.block.pos !== newLead.bomLen) return false
      const oldBody = oldText.slice(oldLead.bomLen)
      if (!oldBody || /^\s/.test(oldBody)) return false
      const newAfter = newText.slice(newLead.block.end)
      const isReexportOrImport = firstStatementIsImportOrReexport(ts, newSf)
      const validDoubleSep = newAfter === `\n\n${oldBody}` || newAfter === `\r\n\r\n${oldBody}`
      const validSingleSep =
        isReexportOrImport && (newAfter === `\n${oldBody}` || newAfter === `\r\n${oldBody}`)
      if (!validDoubleSep && !validSingleSep) return false
    }

    const newCheck = inspectEditorialModuleDocBlock(ts, kind, filePath, newLead.block.raw)
    // Require an explicit `@module` or `@packageDocumentation` tag on the new
    // docblock: untagged comments (even on re-exports) are NEVER exempt.
    if (!newCheck.ok || !newCheck.hasModuleTag) return false

    if (oldLead.block) {
      const oldCheck = inspectEditorialModuleDocBlock(ts, kind, filePath, oldLead.block.raw)
      if (!oldCheck.ok) return false
      // If the old leading docblock lacked `@module`/`@packageDocumentation`,
      // only allow upgrading it when the first statement is an import/re-export
      // (never repurposing a declaration's attached API JSDoc).
      if (!oldCheck.hasModuleTag && !firstStatementIsImportOrReexport(ts, oldSf)) {
        return false
      }
    }

    return true
  } catch (_error) {
    // Fail closed on any unexpected parser error.
    return false
  }
}
