/**
 * One block of the text, usually a paragraph or heading from your markdown
 * renderer. Blocks render in order, in the prose column.
 */
export interface MarginNotesBlock {
  /** Stable id, unique within the page (used as the DOM anchor). */
  id: string
  /** The block's HTML (e.g. `<p>…</p>`). Trusted: it is inserted as is. */
  html: string
  /** Ids of the notes that belong to this block (see {@link MarginNote}). */
  noteIds?: string[]
  /**
   * Draw a small mark in this block's left margin: the one permanent sign on
   * the prose itself (e.g. "written with AI"). Unmarked blocks carry none.
   */
  marked?: boolean
  /**
   * When `true`, `html` already carries its own interactive target elements
   * (for example, individual `<p>` or `<li>` pieces inside a composite
   * blockquote or list with `data-mn-target data-mn-notes="..." tabindex="0"`
   * and optional `data-mn-marked`). The outer wrapper still groups the row and
   * places `noteIds` in the gutter without duplicating focusable attributes or
   * a wrapper-level margin mark.
   */
  targetsInHtml?: boolean
  /**
   * Optional explicit section identifier. Consecutive blocks with the same
   * `section` stay in one layout row (even when the section has no notes or
   * starts with an unnoted heading), and changing `section` always starts a
   * new row so notes never bleed across section boundaries.
   */
  section?: string
}

/** A note shown beside the block(s) it belongs to. */
export interface MarginNote {
  /** Stable id, referenced from {@link MarginNotesBlock.noteIds}. */
  id: string
  /** The kind this note belongs to ({@link MarginNoteKind.id}), for its switch. */
  kind: string
  /**
   * A small label above the note, already translated (e.g. "TL;DR" or
   * "Prompt · claude-fable-5"). Plain text; escaped.
   */
  label?: string
  /** The note's HTML. Trusted: it is inserted as is. */
  html: string
  /**
   * Optional identity key for consecutive-note deduplication. Notes with
   * different `groupKey` values stay separate even when their `kind`, `label`,
   * and `html` match (for example, distinct sections carrying the same fallback
   * message). Omit to group by `(kind, label, html)`.
   */
  groupKey?: string
  /**
   * Set `false` to prevent merging this note with an identical note on an
   * adjacent block. Default `true`.
   */
  merge?: boolean
}

/** A kind of note the reader can show or hide with a switch. */
export interface MarginNoteKind {
  /** Stable id, referenced from {@link MarginNote.kind}. */
  id: string
  /** The switch's visible label, already translated (e.g. "Summaries"). */
  label: string
  /**
   * Optional shorter switch label for the phone bottom bar (e.g. "Summary"
   * when desktop uses "Summaries"). Defaults to {@link label}.
   */
  barLabel?: string
  /** Whether this kind shows before the reader touches its switch. Default `true`. */
  defaultOn?: boolean
  /**
   * Controls how this kind appears in the mobile (`< 768px`) bottom panel:
   * - `'follow'` (default): tracks the reader's current section whenever this
   *   kind's switch is ON; tapping a block does not reveal a `'follow'` kind
   *   while its switch is OFF.
   * - `'tap'`: for per-paragraph notes (such as AI prompts). While its switch
   *   is OFF, tapping or activating a linked block reveals that block's note in
   *   the panel alongside active `'follow'` notes, and a second tap (or "Hide
   *   notes" / `Escape`) dismisses it. While its switch is ON, it also follows
   *   the active section automatically and a second tap still dismisses it for
   *   the current section.
   */
  panel?: 'follow' | 'tap'
  /**
   * The kind's accent colour (any CSS colour). Notes of different kinds are
   * told apart by colour alone: same font, same size. Defaults to
   * `var(--mn-accent-1)`, `var(--mn-accent-2)`, … by position.
   */
  accent?: string
}

/** Options for {@link renderMarginNotes}. */
export interface RenderMarginNotesOptions {
  /** The text, in reading order. */
  blocks: MarginNotesBlock[]
  /** Every note the blocks refer to. A page with none renders centred prose: no gutter, no bar, no switches. */
  notes?: MarginNote[]
  /**
   * The note kinds, in the order their switches appear. Declared kinds with
   * zero placed notes in the rendered rows are omitted automatically from
   * desktop/mobile switches, `data-mn-kinds`, and `data-mn-tap-kinds`, while
   * default-off kinds that do have placed notes remain switchable. Default
   * accent colors (`--mn-accent-1`, `--mn-accent-2`, ...) always resolve
   * against this full declared array so active kinds keep stable colors. Kinds
   * absent here are always shown.
   */
  kinds?: MarginNoteKind[]
  /**
   * Accessible name of the margin mark, already translated (e.g. "Written with
   * AI"). Without it (or with a blank one) the mark is decorative and hidden
   * from assistive technology, since a margin mark carries no meaning on its own.
   */
  markLabel?: string
  /**
   * Id of this layout. Switches rendered elsewhere on the page (e.g. under the
   * title) find their layout by it. Default `'margin-notes'`.
   */
  id?: string
  /**
   * Vertical alignment strategy for desktop margin notes (`'row'` or `'first-target'`).
   *
   * - `'row'` (default): aligns each row's sticky note stack with the first
   *   content element of the row (`--mn-offset`).
   * - `'first-target'`: emits `data-mn-align="first-target"` on the root and
   *   aligns each visible note beside the first target element in its row that
   *   references its id (`[data-mn-target]` or `[data-mn-block]`). Use
   *   {@link collision} to control how dense colliding notes are resolved.
   */
  align?: 'row' | 'first-target'
  /**
   * Dense-annotation collision mode for desktop `align: 'first-target'` (`'space-targets'` default, or `'stack'`).
   *
   * - `'space-targets'` (default): keeps notes readable at full size with zero
   *   overlap and tight target alignment by applying temporary
   *   `--mn-target-offset` top spacing on a distinct colliding target element so
   *   it starts level with its note (preventing downward drift across dense
   *   adjacent notes). Notes sharing the exact same target element stack cleanly
   *   with the gutter gap. All target offsets clear automatically when kinds are
   *   toggled off or on mobile viewports (`< 768px`).
   * - `'stack'`: leaves prose spacing untouched and pushes colliding notes
   *   downward in the gutter with at least the sticky container's gap (notes may
   *   sit below their target line when adjacent blocks are shorter than their notes).
   *
   * Ignored when `align` is `'row'`.
   */
  collision?: 'space-targets' | 'stack'
}

/** What {@link renderMarginNotes} returns. */
export interface RenderedMarginNotes {
  /**
   * The layout: prose, gutter, and the phone bar (with its own switches).
   * Always include {@link marginNotesCss} / {@link marginNotesStyleTag} on
   * every page rendering this HTML (even when `hasNotes` is `false`) so prose
   * sizing, line height, and reading measure stay identical across annotated
   * and note-free pages.
   */
  html: string
  /**
   * The desktop switches for active declared kinds (those with at least one
   * placed note), for you to place (e.g. centred under the title). `''` when
   * `hasNotes` is `false` or no declared kind has placed notes. Hidden at phone
   * width, where the bar's switches replace them.
   */
  switchesHtml: string
  /**
   * Whether any block has a note (when `false`, `html` is plain centred prose
   * and you may omit {@link marginNotesScriptTag}, while still loading
   * {@link marginNotesCss}).
   */
  hasNotes: boolean
}

/** One row of the layout: a run of blocks and the notes shown beside it. */
export interface MarginNotesRow {
  /** The row's key: the id of its first block. */
  id: string
  /** Explicit section identifier when the row's blocks declare `section`. */
  section?: string
  /** The blocks in this row, in order. */
  blocks: MarginNotesBlock[]
  /** Notes shown beside this row (each note appears in exactly one row, its first). */
  notes: MarginNote[]
  /** Every note id any block in this row refers to (for the phone panel). */
  noteIds: string[]
}
