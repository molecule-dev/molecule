import { t } from '@molecule/app-i18n'

import { buildRows, defaultShownKinds } from './rows.js'
import type {
  MarginNote,
  MarginNoteKind,
  MarginNotesRow,
  RenderedMarginNotes,
  RenderMarginNotesOptions,
} from './types.js'

/**
 * Escapes plain text for HTML text and attribute values; pass sanitized HTML to `block.html` and `note.html`.
 *
 * @param s - Plain text.
 * @returns The escaped text.
 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Options for {@link marginNotesTargetAttrs} and {@link buildMarginNotesTargetAttrs}. */
export interface MarginNotesTargetAttrsOptions {
  /** Note IDs associated with this inner target element (must also appear in the owning block's `noteIds`). */
  noteIds: readonly string[]
  /** Draw the left margin mark on this inner target on desktop viewports. */
  marked?: boolean
  /**
   * Optional accessible description for a marked inner target (for example,
   * `"Annotated passage"`). Emitted as `aria-description` so assistive technology
   * receives the same meaning as `markLabel` without altering visible text.
   */
  markLabel?: string
}

/** Attribute value accepted in a {@link MarginNotesTargetAttrMap}. */
export type MarginNotesTargetAttrValue = string | boolean | number | null | undefined

/**
 * Typed HTML attribute map for an inner target element inside a `targetsInHtml` block.
 *
 * Attribute values are stored raw (unescaped) and escaped once by
 * {@link serializeMarginNotesTargetAttrs}. Use {@link buildMarginNotesTargetAttrs}
 * and {@link mergeMarginNotesTargetAttrs} to attach multiple note groups or combine
 * margin-note attributes with unrelated and accessibility attributes without emitting
 * duplicate `data-mn-target` or `data-mn-notes` attributes.
 */
export interface MarginNotesTargetAttrMap {
  'data-mn-target'?: boolean | string
  'data-mn-notes'?: string
  tabindex?: string | number
  'data-mn-marked'?: boolean | string
  'aria-description'?: string
  [attr: string]: MarginNotesTargetAttrValue
}

/** Input accepted by {@link mergeMarginNotesTargetAttrs}. */
export type MarginNotesTargetAttrsSource =
  MarginNotesTargetAttrMap | MarginNotesTargetAttrsOptions | null | undefined

/** Forbidden punctuation/whitespace characters in HTML attribute names. */
const INVALID_HTML_ATTR_CHAR_RE = /[\s"'<>/=]/

/** Validates an HTML attribute name, rejecting empty names, control chars, whitespace, and markup delimiters. */
function isValidHtmlAttrName(name: string): boolean {
  if (!name || INVALID_HTML_ATTR_CHAR_RE.test(name)) return false
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

/** Canonical margin-notes attributes emitted in stable order during serialization. */
const CANONICAL_TARGET_ATTR_ORDER = [
  'data-mn-target',
  'data-mn-notes',
  'tabindex',
  'data-mn-marked',
  'aria-description',
] as const

/** Tracks maps whose `tabindex: '0'` came from the builder default rather than explicit caller configuration. */
const autoDefaultTabIndexMaps = new WeakSet<object>()

/** Splits raw note ID inputs (array or whitespace-delimited string) into trimmed non-empty tokens. */
function parseNoteTokens(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') continue
      for (const token of item.trim().split(/\s+/)) {
        if (token) out.push(token)
      }
    }
    return out
  }
  if (typeof value === 'string') {
    return value.trim().split(/\s+/).filter(Boolean)
  }
  return []
}

/** Appends tokens into `target` while preserving first-seen order and eliminating duplicates. */
function appendUniqueTokens(target: string[], tokens: readonly string[]): void {
  for (const token of tokens) {
    if (!target.includes(token)) target.push(token)
  }
}

/** Appends semicolon-delimited accessible description segments while preserving order and idempotence. */
function appendUniqueDescriptions(target: string[], raw: string): void {
  for (const segment of raw.split('; ')) {
    const trimmed = segment.trim()
    if (trimmed && !target.includes(trimmed)) target.push(trimmed)
  }
}

/** Type guard distinguishing {@link MarginNotesTargetAttrsOptions} from a raw attribute map. */
function isTargetAttrsOptions(
  source: MarginNotesTargetAttrMap | MarginNotesTargetAttrsOptions,
): source is MarginNotesTargetAttrsOptions {
  return Array.isArray((source as MarginNotesTargetAttrsOptions).noteIds)
}

/**
 * Builds a typed {@link MarginNotesTargetAttrMap} for an inner target element inside a
 * `targetsInHtml` block.
 *
 * Values are stored unescaped so maps can be merged repeatedly with
 * {@link mergeMarginNotesTargetAttrs} before escaping once in
 * {@link serializeMarginNotesTargetAttrs}. Remember to include every linked inner
 * `noteIds` entry in the owning block's `noteIds` so {@link renderMarginNotes}
 * places those notes in the gutter and wires mobile panel behavior.
 *
 * @param options - Note links and optional margin-mark metadata.
 * @returns A typed attribute map for the inner target element.
 */
export function buildMarginNotesTargetAttrs(
  options: MarginNotesTargetAttrsOptions,
): MarginNotesTargetAttrMap {
  const ids: string[] = []
  appendUniqueTokens(ids, parseNoteTokens(options.noteIds))
  const attrs: MarginNotesTargetAttrMap = { 'data-mn-target': true }
  let defaultedTabIndex = false
  if (ids.length > 0) {
    attrs['data-mn-notes'] = ids.join(' ')
    attrs.tabindex = '0'
    defaultedTabIndex = true
  }
  if (options.marked) {
    attrs['data-mn-marked'] = true
    const label = options.markLabel?.trim()
    if (label) attrs['aria-description'] = label
  }
  if (defaultedTabIndex) autoDefaultTabIndexMaps.add(attrs)
  return attrs
}

/**
 * Idempotently merges any number of {@link MarginNotesTargetAttrMap} objects and/or
 * {@link MarginNotesTargetAttrsOptions} inputs into one {@link MarginNotesTargetAttrMap}.
 *
 * Merge guarantees:
 * - Note IDs combine as an ordered union (deduplicated, preserving first-seen order).
 * - Emits at most one `data-mn-target` and one `data-mn-notes` attribute.
 * - Preserves unrelated attributes (such as `id`, `class`, `data-*`) and explicit
 *   accessibility attributes (`tabindex`, `role`, `aria-label`, `aria-describedby`,
 *   `aria-description`). An explicit `tabindex` always overrides the default `'0'`.
 * - Combines marked state as a union: if any source marks the element, `data-mn-marked`
 *   remains `true` and distinct `aria-description` / `markLabel` segments are preserved
 *   without duplication.
 * - Stores unescaped values so repeated merges never double-escape; call
 *   {@link serializeMarginNotesTargetAttrs} once when rendering HTML.
 *
 * @param sources - Attribute maps and/or target attribute option objects to merge in order.
 * @returns One normalized, merged attribute map.
 */
export function mergeMarginNotesTargetAttrs(
  ...sources: readonly MarginNotesTargetAttrsSource[]
): MarginNotesTargetAttrMap {
  const noteIds: string[] = []
  const ariaDescriptions: string[] = []
  const classTokens: string[] = []
  let hasClassAttr = false
  const describedByTokens: string[] = []
  let hasDescribedByAttr = false
  let isTarget = false
  let isMarked = false
  let explicitTabIndex: string | number | undefined
  let hadAutoTabIndex = false
  const extras = new Map<string, { name: string; value: MarginNotesTargetAttrValue }>()

  for (const source of sources) {
    if (!source || typeof source !== 'object') continue
    if (isTargetAttrsOptions(source)) {
      isTarget = true
      appendUniqueTokens(noteIds, parseNoteTokens(source.noteIds))
      if (source.marked) {
        isMarked = true
        const label = source.markLabel?.trim()
        if (label) appendUniqueDescriptions(ariaDescriptions, label)
      }
      continue
    }

    const sourceHasAutoTabIndex = autoDefaultTabIndexMaps.has(source)
    for (const [rawKey, value] of Object.entries(source)) {
      if (value === undefined || value === null) continue
      const key = rawKey.toLowerCase()
      if (key === 'data-mn-target') {
        if (value !== false) isTarget = true
        continue
      }
      if (key === 'data-mn-notes') {
        const tokens = parseNoteTokens(value)
        if (tokens.length > 0) {
          isTarget = true
          appendUniqueTokens(noteIds, tokens)
        }
        continue
      }
      if (key === 'data-mn-marked') {
        if (value !== false) isMarked = true
        continue
      }
      if (key === 'aria-description') {
        if (typeof value === 'string' && value.trim()) {
          appendUniqueDescriptions(ariaDescriptions, value)
        }
        continue
      }
      if (key === 'tabindex') {
        if (typeof value === 'boolean') continue
        if (sourceHasAutoTabIndex && String(value) === '0') {
          hadAutoTabIndex = true
        } else {
          explicitTabIndex = value
        }
        continue
      }
      if (key === 'class') {
        if (typeof value === 'string') {
          hasClassAttr = true
          appendUniqueTokens(classTokens, value.trim().split(/\s+/).filter(Boolean))
        }
        continue
      }
      if (key === 'aria-describedby') {
        if (typeof value === 'string') {
          hasDescribedByAttr = true
          appendUniqueTokens(describedByTokens, value.trim().split(/\s+/).filter(Boolean))
        }
        continue
      }
      if (value === false) {
        extras.delete(key)
      } else {
        extras.set(key, { name: rawKey, value })
      }
    }
  }

  const result: MarginNotesTargetAttrMap = {}
  if (isTarget) result['data-mn-target'] = true
  if (noteIds.length > 0) result['data-mn-notes'] = noteIds.join(' ')
  let defaultedTabIndex = false
  if (explicitTabIndex !== undefined) {
    result.tabindex = explicitTabIndex
  } else if (noteIds.length > 0 || hadAutoTabIndex) {
    result.tabindex = '0'
    defaultedTabIndex = true
  }
  if (isMarked) result['data-mn-marked'] = true
  if (ariaDescriptions.length > 0) result['aria-description'] = ariaDescriptions.join('; ')
  if (hasClassAttr && classTokens.length > 0) result.class = classTokens.join(' ')
  if (hasDescribedByAttr && describedByTokens.length > 0) {
    result['aria-describedby'] = describedByTokens.join(' ')
  }
  for (const { name, value } of extras.values()) {
    result[name] = value
  }
  if (defaultedTabIndex) autoDefaultTabIndexMaps.add(result)
  return result
}

/**
 * Serializes a {@link MarginNotesTargetAttrMap} into an HTML attribute string,
 * escaping every attribute value once.
 *
 * Boolean `true` values (and empty strings on `data-mn-target` / `data-mn-marked`)
 * serialize as bare boolean attributes; `false`, `null`, and `undefined` values
 * are omitted. Duplicate case-variant keys are deduplicated before serialization,
 * and invalid HTML attribute names throw a `TypeError`.
 *
 * @param attrs - Attribute map produced by {@link buildMarginNotesTargetAttrs} or {@link mergeMarginNotesTargetAttrs}.
 * @returns An HTML attribute string suitable for embedding in an opening tag.
 */
export function serializeMarginNotesTargetAttrs(attrs: MarginNotesTargetAttrMap): string {
  const normalized = mergeMarginNotesTargetAttrs(attrs)
  const parts: string[] = []
  const emitted = new Set<string>()

  const pushAttr = (name: string, value: MarginNotesTargetAttrValue): void => {
    if (value === undefined || value === null || value === false) return
    if (!isValidHtmlAttrName(name)) {
      throw new TypeError(`Invalid HTML attribute name: "${name}"`)
    }
    const lower = name.toLowerCase()
    if (emitted.has(lower)) return
    emitted.add(lower)
    if (value === true) {
      parts.push(name)
      return
    }
    if ((lower === 'data-mn-target' || lower === 'data-mn-marked') && value === '') {
      parts.push(lower)
      return
    }
    parts.push(`${name}="${escapeHtml(String(value))}"`)
  }

  for (const canonical of CANONICAL_TARGET_ATTR_ORDER) {
    if (canonical in normalized) {
      pushAttr(canonical, normalized[canonical])
    }
  }
  for (const [name, value] of Object.entries(normalized)) {
    if (emitted.has(name.toLowerCase())) continue
    pushAttr(name, value)
  }
  return parts.join(' ')
}

/**
 * Convenience string-rendering API that formats `data-mn-target`, `data-mn-notes`,
 * `tabindex="0"`, `data-mn-marked`, and `aria-description` attributes for a single
 * inner target element inside a `targetsInHtml` block.
 *
 * When attaching multiple note groups or preserving existing attributes on one
 * element, use {@link buildMarginNotesTargetAttrs}, {@link mergeMarginNotesTargetAttrs},
 * and {@link serializeMarginNotesTargetAttrs} instead of concatenating two strings.
 *
 * @param options - Note links and optional margin-mark metadata.
 * @returns An HTML attribute string suitable for embedding in an opening tag.
 */
export function marginNotesTargetAttrs(options: MarginNotesTargetAttrsOptions): string {
  return serializeMarginNotesTargetAttrs(buildMarginNotesTargetAttrs(options))
}

/**
 * Minimal piece shape structurally compatible with `@molecule/app-markdown-marked`'s
 * `MarkdownBlockPiece` (keeps this package decoupled from any markdown provider).
 */
export interface MarginNotesPieceLike {
  readonly id: string
  readonly kind?: string
  readonly html?: string
  readonly text?: string
  readonly proseText?: string
}

/**
 * Minimal block shape structurally compatible with `@molecule/app-markdown-marked`'s
 * `MarkdownBlock`.
 */
export interface MarginNotesBlockLike {
  readonly id: string
  readonly pieces?: readonly MarginNotesPieceLike[]
}

/** Options for {@link createMarginNotesPieceAttributes}. */
export interface CreateMarginNotesPieceAttributesOptions {
  /** Default accessible label applied to marked pieces when the resolver omits `markLabel`. */
  markLabel?: string
  /**
   * When `true`, also emit target attributes on single-piece leaf blocks (`pieces.length <= 1`).
   * Defaults to `false` so leaf blocks rely on `renderMarginNotes`'s outer `[data-mn-block]`
   * wrapper without creating nested focusable elements.
   */
  includeLeafBlocks?: boolean
}

/**
 * Creates a render-time per-piece attribute resolver compatible with
 * `@molecule/app-markdown-marked`'s `parseMarkdownBlocks(markdown, { pieceAttributes })`.
 *
 * By default, only annotates inner pieces of multi-piece composite blocks
 * (`block.pieces.length > 1`, such as blockquotes, lists, and tables) so
 * `targetsInHtml: true` blocks attach `data-mn-target`, `data-mn-notes`,
 * `tabindex="0"`, `data-mn-marked`, and `aria-description` directly during
 * rendering without post-hoc HTML string replacement.
 *
 * @param resolve - Returns target options for a piece, or `null`/`undefined` when unannotated.
 * @param options - Optional default `markLabel` and `includeLeafBlocks` flag.
 * @returns A callback returning a {@link MarginNotesTargetAttrMap} (or `undefined`).
 */
export function createMarginNotesPieceAttributes<
  Piece extends MarginNotesPieceLike = MarginNotesPieceLike,
  Block extends MarginNotesBlockLike = MarginNotesBlockLike,
>(
  resolve: (piece: Piece, block: Block) => MarginNotesTargetAttrsOptions | null | undefined,
  options?: CreateMarginNotesPieceAttributesOptions,
): (piece: Piece, block: Block) => MarginNotesTargetAttrMap | undefined {
  const includeLeafBlocks = options?.includeLeafBlocks ?? false
  const defaultMarkLabel = options?.markLabel
  return (piece: Piece, block: Block): MarginNotesTargetAttrMap | undefined => {
    if (!includeLeafBlocks && block.pieces && block.pieces.length <= 1) return undefined
    const resolved = resolve(piece, block)
    if (!resolved) return undefined
    const hasNotes = parseNoteTokens(resolved.noteIds).length > 0
    if (!hasNotes && !resolved.marked) return undefined
    const markLabel = resolved.markLabel ?? defaultMarkLabel
    return buildMarginNotesTargetAttrs({
      noteIds: resolved.noteIds,
      ...(resolved.marked ? { marked: true } : {}),
      ...(markLabel !== undefined ? { markLabel } : {}),
    })
  }
}

/**
 * Emits accent attributes for a kind. Default slots 1..3 use `data-mn-accent`
 * without an inline `style` attribute so pages stay compliant with strict
 * `style-src 'self'` CSP; explicit `kind.accent` values or slots above 3 emit
 * `--mn-note-accent` inline as well.
 *
 * @param kinds - The declared kinds list.
 * @param kindId - The note's kind id.
 * @returns Leading-space HTML attribute fragment.
 */
function accentAttrs(kinds: MarginNoteKind[], kindId: string): string {
  const i = kinds.findIndex((k) => k.id === kindId)
  const kind = kinds[i]
  const slot = i >= 0 ? i + 1 : 1
  if (kind?.accent) {
    return ` data-mn-accent="${slot}" style="--mn-note-accent: ${escapeHtml(kind.accent)}"`
  }
  if (slot <= 3) {
    return ` data-mn-accent="${slot}"`
  }
  return ` data-mn-accent="${slot}" style="--mn-note-accent: var(--mn-accent-${slot})"`
}

/**
 * Renders the switches for a layout's active kinds while resolving default
 * accent variables against the full declared kinds list so kind accents remain
 * stable when an earlier kind has zero placed notes.
 *
 * @param activeKinds - The kinds with placed notes, in switch order.
 * @param shown - The kinds shown at first.
 * @param rootId - The layout's id.
 * @param placement - `'side'` (desktop, placed by the page) or `'bar'` (the phone bar).
 * @param allKinds - The original declared kinds array used for stable accent lookup.
 * @returns The switch group's HTML, or `''` without active kinds.
 */
function renderSwitches(
  activeKinds: MarginNoteKind[],
  shown: string[],
  rootId: string,
  placement: 'side' | 'bar',
  allKinds: MarginNoteKind[] = activeKinds,
): string {
  if (activeKinds.length === 0) return ''
  const label = escapeHtml(
    t('marginNotes.aria.toggles', undefined, { defaultValue: 'Show or hide notes' }),
  )
  const items = activeKinds
    .map((kind) => {
      const on = shown.includes(kind.id)
      const k = escapeHtml(kind.id)
      const visibleLabel = placement === 'bar' && kind.barLabel ? kind.barLabel : kind.label
      return (
        `<button type="button" role="switch" aria-checked="${on}" data-mn-switch data-mn-kind="${k}"` +
        ` data-mn-for="${escapeHtml(rootId)}" data-mol-id="margin-notes-switch-${placement}-${k}"` +
        `${accentAttrs(allKinds, kind.id)}>` +
        `<span data-mn-track aria-hidden="true"><span data-mn-knob></span></span>` +
        `<span data-mn-switch-label>${escapeHtml(visibleLabel)}</span></button>`
      )
    })
    .join('')
  return (
    `<div role="group" aria-label="${label}" data-mn-switches="${placement}"` +
    ` data-mn-for="${escapeHtml(rootId)}" data-mol-id="margin-notes-switches-${placement}">${items}</div>`
  )
}

/**
 * Renders one canonical note element.
 *
 * Each referenced note is emitted once in its owning row's gutter; on phone
 * viewports {@link attachMarginNotes} moves that single element into the bottom
 * panel while active and restores it to its original gutter position on desktop
 * or dismissal.
 *
 * @param note - The note.
 * @param kinds - The switchable kinds (for its accent).
 * @param rootId - The escaped layout root id.
 * @param rowId - The owning row id.
 * @param hidden - Whether it starts hidden.
 * @returns The note's HTML.
 */
function renderNote(
  note: MarginNote,
  kinds: MarginNoteKind[],
  rootId: string,
  rowId: string,
  hidden: boolean,
): string {
  const label = note.label ? `<p data-mn-note-label>${escapeHtml(note.label)}</p>` : ''
  const noteId = escapeHtml(note.id)
  return (
    `<aside id="${rootId}-note-${noteId}" data-mn-note="${noteId}"` +
    ` data-mn-kind="${escapeHtml(note.kind)}" data-mn-where="gutter"` +
    ` data-mn-home="${escapeHtml(rowId)}" tabindex="0"${hidden ? ' hidden' : ''}` +
    ` data-mol-id="margin-note-gutter-${noteId}"` +
    `${accentAttrs(kinds, note.kind)}>` +
    `${label}<div data-mn-note-body>${note.html}</div></aside>`
  )
}

const HTML_OPEN_TAG_RE = /<[a-zA-Z][a-zA-Z0-9:-]*\b(?:"[^"]*"|'[^']*'|[^>"'])*>/g
const HTML_ID_ATTR_RE = /\s+id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i

/** Collects every existing `id="..."` attribute value from opening tags in an HTML fragment. */
function collectHtmlElementIds(html: string, out: Set<string>): void {
  HTML_OPEN_TAG_RE.lastIndex = 0
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = HTML_OPEN_TAG_RE.exec(html)) !== null) {
    const idMatch = HTML_ID_ATTR_RE.exec(tagMatch[0])
    const value = idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3]
    if (value) out.add(value)
  }
}

/**
 * Resolves a unique wrapper root id disjoint from all existing `id="..."` values
 * inside rendered block and note HTML (checking both the root id itself and
 * every generated `${rootId}-note-${noteId}` gutter note id).
 */
function resolveUniqueRootId(
  preferred: string,
  blocks: RenderMarginNotesOptions['blocks'],
  notes: readonly MarginNote[],
  placedIds: ReadonlySet<string>,
): string {
  const existingIds = new Set<string>()
  for (const block of blocks) {
    collectHtmlElementIds(block.html, existingIds)
  }
  for (const note of notes) {
    if (placedIds.has(note.id)) {
      collectHtmlElementIds(note.html, existingIds)
    }
  }
  const hasCollision = (candidate: string): boolean => {
    const escaped = escapeHtml(candidate)
    if (existingIds.has(candidate) || existingIds.has(escaped)) return true
    for (const noteId of placedIds) {
      const noteDomId = `${candidate}-note-${noteId}`
      if (existingIds.has(noteDomId) || existingIds.has(escapeHtml(noteDomId))) return true
    }
    return false
  }
  if (!hasCollision(preferred)) return preferred
  let suffix = 2
  while (hasCollision(`${preferred}-${suffix}`)) {
    suffix += 1
  }
  return `${preferred}-${suffix}`
}

/**
 * Renders single-node HTML (`align: 'row' | 'first-target'`, `collision: 'space-targets' | 'stack'`);
 * accent slots (`data-mn-accent="1".."3"`) follow declared `kinds` order with zero inline `style`,
 * while explicit `kind.accent` hex or slot `> 3` emits inline `--mn-note-accent`.
 *
 * Targets emit space-separated `data-mn-notes="id1 id2"` (match via `[data-mn-notes~="id"]`);
 * phones (`< 768px`) move active `[data-mn-note]` nodes from gutter into `[data-mn-panel][data-mn-open]`
 * (`data-mn-where="panel"`) and restore them to `[data-mn-home]` on dismiss or resize `>= 768px`.
 *
 * @param options - See {@link RenderMarginNotesOptions}.
 * @returns The layout (`html`, `switchesHtml`, `hasNotes`).
 */
export function renderMarginNotes(options: RenderMarginNotesOptions): RenderedMarginNotes {
  const {
    blocks,
    notes = [],
    kinds = [],
    markLabel,
    id = 'margin-notes',
    align = 'row',
    collision = 'space-targets',
  } = options
  const rows = buildRows(blocks, notes, kinds)
  const placedIds = new Set(rows.flatMap((r) => r.notes.map((n) => n.id)))
  const placedKinds = new Set(rows.flatMap((row) => row.notes.map((note) => note.kind)))
  const activeKinds = kinds.filter((kind) => placedKinds.has(kind.id))
  const hasNotes = placedIds.size > 0
  const shown = defaultShownKinds(activeKinds)
  const switchable = new Set(activeKinds.map((k) => k.id))
  const isShown = (note: MarginNote): boolean =>
    !switchable.has(note.kind) || shown.includes(note.kind)
  const tapOnly = new Set(activeKinds.filter((k) => k.panel === 'tap').map((k) => k.id))
  const resolvedId = resolveUniqueRootId(id, blocks, notes, placedIds)
  const rootId = escapeHtml(resolvedId)
  // A mark carries no meaning on its own: named, it is an image; unnamed, it is decoration.
  const markNamed = typeof markLabel === 'string' && markLabel.trim().length > 0
  const markAttrs = markNamed
    ? ` role="img" aria-label="${escapeHtml(markLabel)}"`
    : ' aria-hidden="true"'

  const renderRow = (row: MarginNotesRow): string => {
    const blocksHtml = row.blocks
      .map((block) => {
        const ids = [...new Set(block.noteIds ?? [])].filter((nid) => placedIds.has(nid))
        const interactive = ids.length > 0 && !block.targetsInHtml
        const markedOuter = Boolean(block.marked) && !block.targetsInHtml
        const mark = markedOuter
          ? `<span data-mn-mark${markAttrs}` +
            ` data-mol-id="margin-notes-mark-${escapeHtml(block.id)}"></span>`
          : ''
        return (
          `<div data-mn-block="${escapeHtml(block.id)}"` +
          `${interactive ? ` data-mn-notes="${escapeHtml(ids.join(' '))}" tabindex="0"` : ''}` +
          `${markedOuter ? ' data-mn-marked' : ''} data-mol-id="margin-notes-block-${escapeHtml(block.id)}">` +
          `${mark}${block.html}</div>`
        )
      })
      .join('')
    const rowNoteIds = row.noteIds.filter((nid) => placedIds.has(nid))
    const gutter = hasNotes
      ? `<div data-mn-gutter role="complementary" aria-label="${escapeHtml(
          t('marginNotes.aria.notes', undefined, { defaultValue: 'Notes' }),
        )}"><div data-mn-sticky>${row.notes
          .map((n) => renderNote(n, kinds, rootId, row.id, !isShown(n)))
          .join('')}</div></div>`
      : ''
    const sectionAttr =
      row.section !== undefined ? ` data-mn-section="${escapeHtml(row.section)}"` : ''
    return (
      `<div data-mn-row="${escapeHtml(row.id)}"${sectionAttr} data-mn-row-notes="${escapeHtml(rowNoteIds.join(' '))}"` +
      ` data-mol-id="margin-notes-row-${escapeHtml(row.id)}"><div data-mn-prose>${blocksHtml}</div>${gutter}</div>`
    )
  }

  let bar = ''
  if (hasNotes) {
    const dismiss = escapeHtml(t('marginNotes.dismiss', undefined, { defaultValue: 'Hide notes' }))
    bar =
      `<div data-mn-bar data-mol-id="margin-notes-bar">` +
      `<div data-mn-panel role="region" aria-live="polite" aria-label="${escapeHtml(
        t('marginNotes.aria.panel', undefined, { defaultValue: 'Notes for this section' }),
      )}" data-mol-id="margin-notes-panel">` +
      `<button type="button" data-mn-dismiss hidden data-mol-id="margin-notes-dismiss">${dismiss}</button></div>` +
      `${renderSwitches(activeKinds, shown, resolvedId, 'bar', kinds)}</div>`
  }

  const alignAttr = align === 'first-target' ? ' data-mn-align="first-target"' : ''
  const collisionAttr =
    align === 'first-target' && collision === 'stack' ? ' data-mn-collision="stack"' : ''
  const html =
    `<div data-mn-root id="${rootId}"${hasNotes ? ' data-mn-has-notes' : ''}${alignAttr}${collisionAttr}` +
    ` data-mn-kinds="${escapeHtml(activeKinds.map((k) => k.id).join(' '))}"` +
    ` data-mn-tap-kinds="${escapeHtml([...tapOnly].join(' '))}" data-mol-id="margin-notes">` +
    `<div data-mn-rows>${rows.map(renderRow).join('')}</div>${bar}</div>`

  return {
    html,
    switchesHtml: hasNotes ? renderSwitches(activeKinds, shown, resolvedId, 'side', kinds) : '',
    hasNotes,
  }
}
