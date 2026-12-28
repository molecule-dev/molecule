/**
 * Types of `@molecule/app-margin-notes-angular` — the Angular counterpart of
 * `@molecule/app-margin-notes-react`, same props and DOM.
 *
 * @module
 */

import type { TemplateRef } from '@angular/core'

/**
 * One block of the text — usually a paragraph or heading from your markdown
 * renderer. Blocks render in order, in the prose column.
 */
export interface MarginNotesBlock {
  /** Stable id, unique within the document (used as the DOM anchor). */
  id: string
  /** The rendered block: a template (or plain text), rendered inside the block wrapper. */
  content: TemplateRef<unknown> | string | number | null | undefined
  /** Ids of the notes that belong to this block (see {@link MarginNote}). */
  noteIds?: string[]
  /**
   * Draw a small mark in this block's left margin — the one permanent sign on
   * the prose itself (e.g. "written with AI"). Unmarked blocks carry none.
   */
  marked?: boolean
}

/** A note shown beside the block(s) it belongs to. */
export interface MarginNote {
  /** Stable id, referenced from {@link MarginNotesBlock.noteIds}. */
  id: string
  /** The kind this note belongs to ({@link MarginNoteKind.id}), for its switch. */
  kind: string
  /** The rendered note: a template (or plain text). */
  content: TemplateRef<unknown> | string | number | null | undefined
}

/** A kind of note the reader can show or hide with a switch. */
export interface MarginNoteKind {
  /** Stable id, referenced from {@link MarginNote.kind}. */
  id: string
  /** The switch's visible label, already translated (e.g. "Summaries"). */
  label: string
  /** Whether this kind shows before the reader touches its switch. Default `true`. */
  defaultOn?: boolean
  /**
   * How this kind reaches the phone panel. `'follow'` (default): the panel
   * shows it for the section being read, following the reader. `'tap'`: only
   * when the reader presses the pin button of a block it belongs to (and gone
   * on the second press) — for notes about one paragraph rather than the
   * section. The pin shows the note even while its switch is off: on a phone
   * the pin is how it is found.
   */
  panel?: 'follow' | 'tap'
}

/**
 * `<MarginNotes>` props. Named as in React; any other HTML attribute (`id`,
 * `aria-label`, `role`, …) binds onto the host element the same way React's
 * `...rest` reaches its root.
 */
export interface MarginNotesProps {
  /** The text, in reading order. */
  blocks: MarginNotesBlock[]
  /** Every note the blocks refer to. A document with none renders centred prose with no gutter. */
  notes?: MarginNote[]
  /** The note kinds, in the order their switches appear. Kinds absent here are always shown. */
  kinds?: MarginNoteKind[]
  /**
   * Accessible name of the margin mark, already translated (e.g. "Written with
   * AI"). Without it (or with a blank one) the mark is decorative and hidden
   * from assistive technology — a margin mark carries no meaning on its own.
   */
  markLabel?: string
  /** Width of the prose column (a CSS length). Default `38rem`. */
  measure?: string
  /** Width of the notes column (a CSS length). Default `18rem`. */
  gutterWidth?: string
  /**
   * Vertical alignment strategy for desktop margin notes.
   *
   * - `'row'` (default): aligns each row's gutter note stack with the first
   *   content element of the row.
   * - `'first-target'`: aligns each visible desktop note beside the first block
   *   in its row that references its id, stably sorting visible notes by
   *   measured target top position with collision-aware downward stacking, and
   *   resets per-note offsets and home order on mobile viewports.
   */
  align?: 'row' | 'first-target'
  /** Controlled: the ids of the kinds currently shown. Omit to let the component own it. */
  shownKinds?: string[]
  /** Called with the new list of shown kind ids whenever the reader flips a switch. */
  onShownKindsChange?: (shown: string[]) => void
  /** Extra classes on the outer wrapper. */
  className?: string
  /**
   * Inline style for the outer wrapper (React's camelCase style object). Its
   * `coverImage` (an image URI) paints the image behind the wrapper, centred and
   * sized to cover it.
   */
  style?: Record<string, string | number | undefined>
  /**
   * Web-only inline style for the outer wrapper (React's `webStyle`), applied
   * after `style`. The notes layout's own max width still wins.
   */
  webStyle?: Record<string, string | number | undefined>
  /** Optional content projected after the document rows inside the layout container. */
  children?: unknown
}

/** One row of the layout: a run of blocks and the notes shown beside it. */
export interface MarginNotesRow {
  /** The row's key: the id of its first block. */
  id: string
  /** The blocks in this row, in order. */
  blocks: MarginNotesBlock[]
  /** Notes shown beside this row — each note appears in exactly one row, its first. */
  notes: MarginNote[]
  /** Every note id any block in this row refers to (for the phone panel). */
  noteIds: string[]
}
