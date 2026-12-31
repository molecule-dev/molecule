/**
 * Framework-free long-form reading layout with sticky desktop margin notes and
 * a phone bottom panel as plain HTML + CSS + JS.
 *
 * @example
 * ```typescript
 * import {
 *   renderMarginNotes,
 *   marginNotesCss,
 *   marginNotesScript,
 *   escapeHtml,
 * } from '@molecule/app-margin-notes-html'
 *
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: [{ id: 'b0', section: 's', html: '<p>Text.</p>', noteIds: ['n0'], marked: true }],
 *   notes: [{ id: 'n0', kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml('Brief.')}</p>` }],
 *   kinds: [{ id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true }],
 * })
 *
 * // Emit external assets for strict CSP; load margin-notes.css BEFORE site.css.
 * const assets = { 'margin-notes.css': marginNotesCss, 'margin-notes.js': marginNotesScript }
 * console.log(Object.keys(assets), layout.hasNotes, layout.switchesHtml, layout.html)
 * ```
 *
 * @example
 * ```typescript
 * // Multi-kind follow + tap panels with strict-CSP external asset ordering:
 * import {
 *   renderMarginNotes,
 *   marginNotesCss,
 *   marginNotesScript,
 *   escapeHtml,
 * } from '@molecule/app-margin-notes-html'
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
 *     { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true, panel: 'follow' },
 *     { id: 'note', label: 'Notes', barLabel: 'Note', defaultOn: false, panel: 'tap' },
 *   ],
 *   markLabel: 'Annotated passage',
 * })
 * const assets = { 'margin-notes.css': marginNotesCss, 'margin-notes.js': marginNotesScript }
 * const html = [
 *   '<link rel="stylesheet" href="/margin-notes.css">', // BEFORE site.css on ALL reading pages
 *   '<link rel="stylesheet" href="/site.css">',
 *   layout.switchesHtml,
 *   layout.html,
 *   layout.hasNotes ? '<script src="/margin-notes.js" defer></script>' : '',
 * ].join('\n')
 * console.log(Object.keys(assets), html.length)
 * ```
 *
 * @remarks
 * ### Primary Contract
 *
 * - **Inputs and output:** `renderMarginNotes({ blocks, notes?, kinds?, align?, collision?, markLabel?, id? })` returns `{ html, switchesHtml, hasNotes }`. Blocks take `{ id, html, noteIds?, marked?, section?, targetsInHtml? }`; notes take `{ id, kind, label?, html, groupKey?, merge? }`; kinds take `{ id, label, barLabel?, defaultOn?, panel?, accent? }`. Unreferenced notes and zero-note kinds are omitted automatically (`switchesHtml` is `''` when none apply), while default-off placed kinds remain switchable and default accents (`data-mn-accent="1".."3"`) keep their declared index. Labels are escaped; pass plain text in `block.html`/`note.html` through `escapeHtml()`.
 * - **Asset order and strict CSP:** load `marginNotesCss` (external `<link rel="stylesheet">` for strict `script-src 'self'; style-src 'self'` CSP, or inline `marginNotesStyleTag()`) BEFORE site CSS on every reading page (annotated and plain) so prose shares one scale and site CSS overrides `--mn-*` cleanly. Load `marginNotesScript` (external `<script defer>`, inline `marginNotesScriptTag()`, or `attachMarginNotes()`) once after `layout.html` only when `layout.hasNotes` is `true`. Default slots 1..3 emit zero inline `style` attributes.
 * - **Responsive (`768px`) and single-node movement:** each note renders once in HTML. At `>= 768px`, annotated roots center prose plus gutter (`--mn-measure + --mn-gap + --mn-gutter`), plain roots center at `--mn-measure`, side switches show, and `[data-mn-bar]` hides; `align: 'first-target'` aligns each note beside its first target (`collision: 'space-targets'` default or `'stack'`). At `< 768px` with JS (`[data-mn-attached]`), `panel: 'follow'` tracks the active section on scroll, `panel: 'tap'` reveals on target tap, the single canonical note moves into `[data-mn-panel]` and restores its gutter slot on dismissal (second tap, `[data-mn-dismiss]`, `Escape`) or resize to `>= 768px`, and `--mn-bar-space` reserves `body::after` clearance automatically (do not add root bottom padding or a second bar). Without JS, default-on notes render inline and `[data-mn-bar]` hides.
 * - **Inner targets and i18n:** for composite wrappers (`<blockquote>`, `<ul>`), set `targetsInHtml: true`, include every inner note ID in the block's `noteIds`, and stamp children via `marginNotesTargetAttrs()` or compose groups/attrs via `buildMarginNotesTargetAttrs()`, `mergeMarginNotesTargetAttrs()`, and `serializeMarginNotesTargetAttrs()`. Translates via `@molecule/app-i18n` (`@molecule/app-locales-margin-notes`); React apps use `@molecule/app-margin-notes-react`.
 *
 * ### Styling
 *
 * `marginNotesCss` selects exclusively on `data-mn-*` attributes (`768px` breakpoint) and exposes these `:root` / `[data-mn-root]` custom properties:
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
 * | `--mn-sticky-top` | `1rem` | sticky gutter offset and mobile reading line (supports `calc()`, `clamp()`, `vh`) |
 * | `--mn-surface` | `Canvas` | phone bottom bar background |
 * | `--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space` | runtime | maintained automatically by `attachMarginNotes()` |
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
 *   renderMarginNotes,
 *   buildMarginNotesTargetAttrs,
 *   mergeMarginNotesTargetAttrs,
 *   serializeMarginNotesTargetAttrs,
 *   escapeHtml,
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
 * @module
 */

export * from './client.js'
export * from './render.js'
export * from './rows.js'
export * from './styles.js'
export * from './types.js'
