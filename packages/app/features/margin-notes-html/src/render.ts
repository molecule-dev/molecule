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

/** Options for {@link marginNotesTargetAttrs}. */
export interface MarginNotesTargetAttrsOptions {
  /** Note IDs associated with this inner target element (must also appear in the owning block's `noteIds`). */
  noteIds: readonly string[]
  /** Draw the left margin mark on this inner target on desktop viewports. */
  marked?: boolean
  /**
   * Optional accessible description for a marked inner target (for example,
   * `"Written with AI"`). Emitted as `aria-description` so assistive technology
   * receives the same meaning as `markLabel` without altering visible text.
   */
  markLabel?: string
}

/**
 * Formats `data-mn-target`, `data-mn-notes`, `tabindex="0"`, `data-mn-marked`, and `aria-description` attrs for inner elements inside `targetsInHtml` blocks.
 *
 * @param options - Note links and optional margin-mark metadata.
 * @returns An HTML attribute string suitable for embedding in an opening tag.
 */
export function marginNotesTargetAttrs(options: MarginNotesTargetAttrsOptions): string {
  const ids = [...new Set(options.noteIds.map((id) => id.trim()).filter(Boolean))]
  const parts: string[] = ['data-mn-target']
  if (ids.length > 0) {
    parts.push(`data-mn-notes="${escapeHtml(ids.join(' '))}"`, 'tabindex="0"')
  }
  if (options.marked) {
    parts.push('data-mn-marked')
    const label = options.markLabel?.trim()
    if (label) parts.push(`aria-description="${escapeHtml(label)}"`)
  }
  return parts.join(' ')
}

/**
 * The accent colour of a kind: its own `accent`, else `--mn-accent-<n>` by position.
 *
 * @param kinds - The switchable kinds.
 * @param kindId - The note's kind.
 * @returns A CSS colour value.
 */
function accentOf(kinds: MarginNoteKind[], kindId: string): string {
  const i = kinds.findIndex((k) => k.id === kindId)
  const kind = kinds[i]
  if (kind?.accent) return kind.accent
  return `var(--mn-accent-${i >= 0 ? i + 1 : 1})`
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
        ` style="--mn-note-accent: ${escapeHtml(accentOf(allKinds, kind.id))}">` +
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
    ` style="--mn-note-accent: ${escapeHtml(accentOf(kinds, note.kind))}">` +
    `${label}<div data-mn-note-body>${note.html}</div></aside>`
  )
}

/**
 * Renders single-node HTML with `data-mn-root`/`row`/`block`/`target`/`note`/`switch`/`panel` attrs, `align` (`'row'|'first-target'`), and no-JS fallback.
 *
 * Every canonical referenced note renders once in the HTML (no duplicate panel
 * copy). Desktop: the prose column and, beside it, a narrower notes column;
 * each note lines up with the block(s) it belongs to and stays in view while
 * its section scrolls past. Phone without JS: each section's default-on notes
 * read cleanly inline beneath its prose. Phone with {@link marginNotesScript}:
 * a fixed bottom bar holds the switches and moves the active section's single
 * note element(s) into the panel, restoring them to their gutter homes on
 * resize or dismissal.
 *
 * @param options - See {@link RenderMarginNotesOptions}.
 * @returns The layout, the desktop switches to place, and whether it has notes.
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
  const rootId = escapeHtml(id)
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
          `<div data-mn-block id="${escapeHtml(block.id)}"` +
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
      `${renderSwitches(activeKinds, shown, id, 'bar', kinds)}</div>`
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
    switchesHtml: hasNotes ? renderSwitches(activeKinds, shown, id, 'side', kinds) : '',
    hasNotes,
  }
}
