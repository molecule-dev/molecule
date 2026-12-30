/**
 * Long-form reading layout with margin notes beside each paragraph as plain
 * HTML, for static sites and server-rendered pages without React.
 *
 * Include `marginNotesStyleTag()` (or `marginNotesCss`) BEFORE site CSS on
 * every reading page (annotated and plain) so both share one type scale; gate
 * only `marginNotesScriptTag()` on `layout.hasNotes`. `block.html` and
 * `note.html` are trusted HTML; escape plain text with `escapeHtml()`.
 *
 * @example
 * ```typescript
 * import { escapeHtml, marginNotesScriptTag, marginNotesStyleTag, renderMarginNotes } from '@molecule/app-margin-notes-html'
 *
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: [
 *     { id: 'b0', section: 'intro', html: '<h2>Overview</h2>', noteIds: ['s0'] },
 *     { id: 'b1', section: 'intro', html: '<p>Drafted text.</p>', noteIds: ['s0', 'p0'], marked: true },
 *   ],
 *   notes: [
 *     { id: 's0', kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml('Summary.')}</p>` },
 *     { id: 'p0', kind: 'note', label: 'Note', html: `<p>${escapeHtml('Context.')}</p>` },
 *   ],
 *   kinds: [
 *     { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
 *     { id: 'note', label: 'Notes', defaultOn: false, panel: 'tap' },
 *   ],
 * })
 * const head = marginNotesStyleTag()
 * const body = `${layout.switchesHtml}${layout.html}${layout.hasNotes ? marginNotesScriptTag() : ''}`
 * ```
 *
 * @remarks
 * ### Compact Contract
 *
 * - **`targetsInHtml` and inner target composition:** for composite wrappers (`<blockquote>`, `<ul>`), set `targetsInHtml: true` on the block and stamp inner elements with `marginNotesTargetAttrs(options)` (single call) or compose multiple note groups and unrelated/a11y attributes with `buildMarginNotesTargetAttrs()`, `mergeMarginNotesTargetAttrs()`, and `serializeMarginNotesTargetAttrs()` (ordered deduplicated union of note IDs, one `data-mn-target` and one `data-mn-notes`, explicit `tabindex`/`aria-*`/`role` preserved, marked state combined as a union, values escaped once on final serialization). The owning block's `noteIds` MUST include every linked inner-note ID so `renderMarginNotes()` places each note in the gutter and wires mobile panel behavior.
 * - **Alignment and collision modes (`>= 768px`):** `align: 'row'` (default) aligns each row's sticky note stack with its opening block (`--mn-offset`). `align: 'first-target'` aligns each visible note beside its first matching `[data-mn-target]` or `[data-mn-block]` and recomputes on `document.fonts.ready`, resize, visibility change, switch toggles, and `ResizeObserver`. Under `align: 'first-target'`, `collision: 'space-targets'` (default) applies temporary `--mn-target-offset` spacing on distinct colliding targets so notes never overlap; `collision: 'stack'` keeps prose spacing untouched and stacks colliding notes downward via `--mn-note-offset`.
 * - **768px breakpoint and single-canonical-node mobile panel (`< 768px`):** each referenced note renders once in the HTML. At `>= 768px`, annotated roots center prose plus gutter at `calc(var(--mn-measure) + var(--mn-gap) + var(--mn-gutter))`, note-free roots center prose at `--mn-measure`, side switches show, and `[data-mn-bar]` is hidden. At `< 768px` with JS attached (`[data-mn-attached]`), `kinds[].panel: 'follow'` (default) tracks the active section on scroll via `IntersectionObserver`, while `panel: 'tap'` reveals a note only when its target is tapped; the runtime moves the single canonical note DOM node into `[data-mn-panel]` and restores its exact gutter slot and order on dismissal (second tap, `[data-mn-dismiss]`, or `Escape`) or resize to `>= 768px`.
 * - **No-JS behavior (`:not([data-mn-attached])`):** on `< 768px`, default-on notes display inline beneath each section's prose and `[data-mn-bar]` stays hidden.
 * - **Styling and CSS custom properties:** include `marginNotesStyleTag()` (or `marginNotesCss`) BEFORE site CSS on every reading page. Override `--mn-measure` (`36rem`), `--mn-gutter` (`18rem`), `--mn-gap` (`2.5rem`), `--mn-sticky-top` (`1rem`, supports `calc()`, `clamp()`, `vh`), `--mn-prose-size` / `--mn-prose-size-phone`, `--mn-line-height`, `--mn-note-scale` / `--mn-panel-scale`, `--mn-accent-1`..`3`, and `--mn-surface` on `:root` or `[data-mn-root]`. Runtime-owned variables (`--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, and `--mn-bar-space` on `document.documentElement` for automatic mobile `body::after` bottom clearance) are maintained by `attachMarginNotes()`. Do NOT add redundant bottom padding to `[data-mn-root]` or build a second bottom bar.
 *
 * ### Behavioral Guarantees
 *
 * - **Renderer inputs and automatic switch filtering:** `renderMarginNotes({ blocks, notes?, kinds, align?, collision?, markLabel?, id? })`
 *   returns `{ html, switchesHtml, hasNotes }`. Each block provides `{ id, html, noteIds?, marked?, section?, targetsInHtml? }`;
 *   each note provides `{ id, kind, label, html }`; each kind provides `{ id, label, barLabel?, defaultOn?, panel? }`.
 *   Unreferenced notes are omitted, each referenced canonical note renders once in the HTML, and declared kinds with zero placed notes are omitted automatically from desktop/mobile switches, `data-mn-kinds`, and `data-mn-tap-kinds` (while default-off kinds with placed notes stay switchable, undeclared kinds stay visible, and `--mn-accent-*` colors always resolve against the original `kinds` array). `switchesHtml` is `''` when `hasNotes` is `false` or no declared kind has placed notes.
 * - **Required HTML, CSS, and client order:** emit `marginNotesStyleTag()` (or `marginNotesCss`) BEFORE site CSS on every reading page (both annotated and plain) so prose shares one scale and site CSS overrides custom properties cleanly. Render `layout.switchesHtml` and `layout.html` directly without wrapping or duplicating note nodes, and emit `marginNotesScriptTag()` (or call `attachMarginNotes()`) once after the layout when `layout.hasNotes` is `true`.
 * - **Automatic mobile bottom-bar clearance:** on viewports `< 768px`, once `attachMarginNotes()` marks the root `[data-mn-attached]`, `marginNotesCss` automatically reserves bottom-of-page clearance via `html:has([data-mn-root][data-mn-has-notes][data-mn-attached] [data-mn-bar]) body::after` using `height: var(--mn-bar-space, 9rem)`. The runtime measures the tallest active `[data-mn-bar]` (including open panel height across `ResizeObserver` and `transitionend`) and writes `--mn-bar-space` as `maxHeight + 16px` on `document.documentElement`, restoring any prior value on disposal. Do NOT add redundant bottom padding to `[data-mn-root]` or build a second bottom bar. Without JS (`:not([data-mn-attached])`), default-on notes display inline beneath prose and `[data-mn-bar]` stays hidden.
 * - **Desktop layout and alignment modes:** on viewports `>= 768px`, annotated roots center prose plus gutter together (`max-width: calc(var(--mn-measure) + var(--mn-gap) + var(--mn-gutter))`); note-free roots center prose alone at `--mn-measure`. `align: 'row'` (default) aligns each row's sticky note stack with its opening block. `align: 'first-target'` aligns each visible note beside its first matching `[data-mn-target]` or `[data-mn-block]` and recomputes on `document.fonts.ready`, resize, visibility change, switch toggles, and `ResizeObserver`.
 * - **Collision handling:** in `align: 'first-target'` mode, `collision: 'space-targets'` (default) adds temporary `--mn-target-offset` spacing on distinct colliding targets so notes never overlap; `collision: 'stack'` leaves prose spacing untouched and stacks colliding notes downward via `--mn-note-offset`.
 * - **Panel modes and single-node movement:** `kinds[].panel` defaults to `'follow'` (active section notes move into `[data-mn-panel]` on phones as the reader scrolls via `IntersectionObserver`). `panel: 'tap'` reveals a note on mobile only when its target block is tapped. On `< 768px`, the runtime moves the single canonical note DOM node into `[data-mn-panel]` and restores its exact gutter slot and order on dismissal or viewport resize.
 * - **Dismissal and controls:** desktop (`side`) and mobile (`bar`) `role="switch"` controls stay synchronized and initialize from `kinds[].defaultOn`. On phones, tapping the active pinned target again, activating `[data-mn-dismiss]` ("Hide notes"), or pressing `Escape` dismisses the panel and restores notes to the gutter. `attachMarginNotes()` is idempotent, returns a disposer, and auto-disposes when the root detaches.
 * - **Trusted HTML handling:** `block.html` and `note.html` are inserted as trusted HTML; always pass untrusted or plain text through `escapeHtml()` before interpolation. Note labels and switch labels are escaped automatically by the renderer.
 *
 * ### Styling
 *
 * `marginNotesCss` selects exclusively on `data-mn-*` attributes (breakpoint
 * fixed at `768px`) and exposes these `:root` / `[data-mn-root]` custom properties:
 *
 * | property | default | purpose |
 * |---|---|---|
 * | `--mn-measure` | `36rem` | prose column width |
 * | `--mn-gutter` | `18rem` | desktop notes column width |
 * | `--mn-gap` | `2.5rem` | space between prose and gutter |
 * | `--mn-prose-size` / `--mn-prose-size-phone` | `1.25rem` / `1.125rem` | prose font size (desktop / phone) |
 * | `--mn-line-height` | `1.6` | prose line height |
 * | `--mn-note-scale` / `--mn-panel-scale` | `0.75` / `0.8` | note text scale (desktop / phone) |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` | default kind colors (auto dark-mode overrides) |
 * | `--mn-sticky-top` | `1rem` | sticky gutter offset and mobile reading line (set to sticky header height; supports `calc()`, `clamp()`, `vh`) |
 * | `--mn-surface` | `Canvas` | phone bottom bar background |
 * | `--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space` | runtime | computed automatically by `attachMarginNotes()` |
 *
 * ### Composite Targets & Translations
 *
 * - Pass `section` on blocks for explicit section boundaries (including note-free sections).
 * - For mixed child elements inside one wrapper (`<blockquote>`, `<ul>`), set
 *   `targetsInHtml: true`, include every linked inner-note ID in the owning block's
 *   `noteIds`, and stamp children with `marginNotesTargetAttrs()` or compose
 *   multiple note groups onto one element with `buildMarginNotesTargetAttrs()`,
 *   `mergeMarginNotesTargetAttrs()`, and `serializeMarginNotesTargetAttrs()`.
 * - UI chrome translates via `@molecule/app-i18n` (`@molecule/app-locales-margin-notes`).
 *   For React apps, use `@molecule/app-margin-notes-react`.
 *
 * ### Selectors for Tests
 *
 * | Element | `data-mol-id` | also |
 * |---|---|---|
 * | layout root | `margin-notes` | `[data-mn-root]`, `[data-mn-has-notes]`, `[data-mn-align="first-target"]` |
 * | switch group | `margin-notes-switches-<side\|bar>` | `[data-mn-switches]` |
 * | switch button | `margin-notes-switch-<side\|bar>-<kind>` | `[data-mn-switch][data-mn-kind=<kind>]`, `aria-checked` |
 * | row / block | `margin-notes-row-<blockId>` / `margin-notes-block-<blockId>` | `[data-mn-row]`, `[data-mn-block]`, `[data-mn-notes]` |
 * | inner target | (caller element) | `[data-mn-target]`, `[data-mn-notes]`, `[data-mn-marked]` |
 * | note | `margin-note-<gutter\|panel>-<noteId>` | `[data-mn-note]`, `hidden` when off |
 * | mobile bar / panel / dismiss | `margin-notes-bar` / `margin-notes-panel` / `margin-notes-dismiss` | `[data-mn-open]` |
 *
 * ### Extended Examples
 *
 * Composite block with `targetsInHtml: true`, merging two note kinds and custom attributes onto one inner element:
 *
 * ```typescript
 * import {
 *   buildMarginNotesTargetAttrs,
 *   escapeHtml,
 *   mergeMarginNotesTargetAttrs,
 *   renderMarginNotes,
 *   serializeMarginNotesTargetAttrs,
 * } from '@molecule/app-margin-notes-html'
 *
 * const mergedTargetAttrs = serializeMarginNotesTargetAttrs(
 *   mergeMarginNotesTargetAttrs(
 *     { id: 'quoted-line', class: 'lead-quote', 'aria-label': 'Annotated quotation' },
 *     buildMarginNotesTargetAttrs({ noteIds: ['s1'] }),
 *     buildMarginNotesTargetAttrs({ noteIds: ['p1'], marked: true, markLabel: 'Annotated passage' }),
 *   ),
 * )
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: [{
 *     id: 'sec-1-quote',
 *     section: 'sec-1',
 *     targetsInHtml: true,
 *     noteIds: ['s1', 'p1'],
 *     html: `<blockquote><p>Primary quote.</p><p ${mergedTargetAttrs}>Annotated quote.</p></blockquote>`,
 *   }],
 *   notes: [
 *     { id: 's1', kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml('Section summary.')}</p>` },
 *     { id: 'p1', kind: 'note', label: 'Note', html: `<p>${escapeHtml('Context for the quote.')}</p>` },
 *   ],
 *   kinds: [
 *     { id: 'summary', label: 'Summaries', defaultOn: true },
 *     { id: 'note', label: 'Notes', defaultOn: false, panel: 'tap' },
 *   ],
 * })
 * ```
 *
 * Build-time helper mapping content spans into sections and margin notes:
 *
 * ```typescript
 * import {
 *   escapeHtml,
 *   renderMarginNotes,
 *   type MarginNote,
 *   type MarginNotesBlock,
 * } from '@molecule/app-margin-notes-html'
 *
 * interface Span { text: string; annotated?: boolean; note?: string; label?: string }
 *
 * export function renderAnnotatedBody(
 *   spans: Span[],
 *   summaries: Record<number, string>,
 *   renderBlock: (markdown: string) => string,
 * ): { body: string; switches: string } {
 *   const notes: MarginNote[] = []
 *   const noteIdsByText = new Map<string, string>()
 *   let summaryId: string | undefined
 *   const blocks: MarginNotesBlock[] = spans.map((span, i) => {
 *     if (/^#{1,6}\s/.test(span.text) || i === 0) {
 *       summaryId = summaries[i] ? `summary-${i}` : undefined
 *       if (summaryId) {
 *         notes.push({ id: summaryId, kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml(summaries[i])}</p>` })
 *       }
 *     }
 *     const noteIds = summaryId ? [summaryId] : []
 *     if (span.annotated && span.note) {
 *       let id = noteIdsByText.get(span.note)
 *       if (!id) {
 *         id = `note-${noteIdsByText.size}`
 *         noteIdsByText.set(span.note, id)
 *         notes.push({ id, kind: 'note', label: span.label ?? 'Note', html: `<p>${escapeHtml(span.note)}</p>` })
 *       }
 *       noteIds.push(id)
 *     }
 *     return { id: `block-${i}`, html: renderBlock(span.text), noteIds, marked: Boolean(span.annotated) }
 *   })
 *   const { html, switchesHtml } = renderMarginNotes({
 *     blocks,
 *     notes,
 *     kinds: [
 *       { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true },
 *       { id: 'note', label: 'Notes', barLabel: 'Note', defaultOn: false, panel: 'tap' },
 *     ],
 *     markLabel: 'Annotated passage',
 *   })
 *   return { body: html, switches: switchesHtml }
 * }
 * ```
 *
 * @module
 */

export * from './client.js'
export * from './render.js'
export * from './rows.js'
export * from './styles.js'
export * from './types.js'
