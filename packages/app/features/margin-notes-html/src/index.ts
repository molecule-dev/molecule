/**
 * Framework-free reading layout with sticky desktop margin notes, a phone bottom
 * panel (HTML + CSS + JS), and Playwright assertions at
 * `@molecule/app-margin-notes-html/testing`.
 *
 * - **Assets and CSP:** load `marginNotesCss` BEFORE site CSS on ALL pages so
 *   prose shares one scale and site CSS overrides `:where(:root)` `--mn-*`; load
 *   `marginNotesScript` only when `layout.hasNotes` is `true` (plain pages emit
 *   zero gutter/bar/switches and NEVER set `data-mn-attached`). Slots `1..3`
 *   emit zero inline `style`.
 * - **State (`isPhone` `< 768px`):** each note renders once (`[data-mn-home]`).
 *   Desktop (`>= 768px`): side switches show, bar hides, annotated roots center
 *   `--mn-measure + --mn-gap + --mn-gutter`, plain roots center `--mn-measure`,
 *   notes sit in `[data-mn-sticky]` (`data-mn-where="gutter"`, `tabindex="0"`).
 *   Phone (`< 768px`, `[data-mn-attached]`): fixed `[data-mn-bar]` holds synced
 *   `aria-checked` switches, reserves `body::after` via `--mn-bar-space`, and
 *   moves active notes into `30vh` `[data-mn-panel][data-mn-open]`
 *   (`data-mn-where="panel"`, `tabindex="-1"`). `'follow'`/`'tap'` follow while
 *   ON; `'tap'` while OFF reveals on tap/`Enter`/`Space` (`data-mn-pinned`,
 *   unhides `[data-mn-dismiss]`) and dismisses on second tap, `[data-mn-dismiss]`,
 *   `Escape`, section change, or toggle; notes return on dismiss or resize
 *   `>= 768px`. Without JS (`:not([data-mn-attached])`), bar hides and gutter
 *   renders inline. Desktop hover/focus track independently: prose sets
 *   `[data-mn-emphasis]` on notes; note sets `[data-mn-tint]` + `--mn-tint-color`.
 *
 * | CSS var / contract | Default | Behavior |
 * |---|---|---|
 * | `--mn-measure` / `--mn-gutter` / `--mn-gap` | `36rem` / `18rem` / `2.5rem` | Centered prose and desktop grid |
 * | `--mn-prose-size` / `--mn-prose-size-phone` / `--mn-line-height` | `1.25rem` / `1.125rem` / `1.6` | Shared prose typography |
 * | `--mn-note-scale` / `--mn-panel-scale` / `--mn-sticky-top` / `--mn-surface` | `0.75` / `0.8` / `1rem` / `Canvas` | Note scale, sticky top, bar surface |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` | Dark OS (unless `[data-theme="light"]`/`.light`) or `[data-theme="dark"]`/`.dark` |
 * | Runtime vars | `attachMarginNotes()` | `--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space`, `--mn-note-accent`, `--mn-tint-color` |
 * | `align` / `collision` / `includeLeafBlocks` | `'row'` / `'space-targets'` / `false` | `'first-target'` aligns to target (`'space-targets'` vs `'stack'`); `createMarginNotesPieceAttributes` skips leaf blocks unless `true` |
 * | Reading line | `--mn-sticky-top` (`<= 45%`) | `getMarginNotesReadingLineTop(root)` (`px`/`rem`/`calc`/`clamp`/`vh`); `scrollMarginNotesSectionIntoView(row)` clears prior rows |
 *
 * | Region | `data-mn-*` attrs and `data-mol-id` selectors |
 * |---|---|
 * | Root / switches | `data-mn-root`, `data-mn-has-notes`, `data-mn-attached`, `data-mn-align`, `data-mn-collision`, `data-mn-kinds`, `data-mn-tap-kinds`, `margin-notes-switch-<side\|bar>-<kind>` |
 * | Row / note / bar | `data-mn-row`, `data-mn-target`, `data-mn-notes`, `data-mn-marked`, `data-mn-target-spaced`, `data-mn-tint`, `data-mn-pinned`, `data-mn-where`, `data-mn-emphasis`, `margin-note-<gutter\|panel>-<id>`, `margin-notes-{bar,panel,dismiss}` (`data-mn-open`) |
 *
 * @example
 * ```typescript
 * import { parseMarkdownBlocks } from '@molecule/app-markdown-marked'
 * import { createMarginNotesPieceAttributes, escapeHtml, renderMarginNotes } from '@molecule/app-margin-notes-html'
 *
 * const doc = parseMarkdownBlocks('## Intro\n\n> Lead.\n>\n> Quoted.', {
 *   pieceAttributes: createMarginNotesPieceAttributes((p) => (p.id === 'block-1-p1' ? { noteIds: ['s0', 'n0'], marked: true } : undefined)),
 * })
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: doc.blocks.map((b) => ({ id: b.id, section: 's', html: b.html, targetsInHtml: b.pieces.length > 1, noteIds: ['s0', 'n0'] })),
 *   notes: [{ id: 's0', kind: 'summary', html: `<p>${escapeHtml('TL;DR.')}</p>` }, { id: 'n0', kind: 'note', html: `<p>${escapeHtml('Context.')}</p>` }],
 *   kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }, { id: 'note', label: 'Notes', defaultOn: false, panel: 'tap' }],
 * })
 * ```
 *
 * @example
 * ```typescript
 * // Playwright (desktop + phone hasTouch: true) structured measurements
 * import {
 *   assertMarginNotesDesktopGeometry, assertMarginNotesHoverFocus, assertMarginNotesPhonePanel,
 *   assertMarginNotesPlainDocument, assertMarginNotesSwitches, assertMarginNotesTapTargets,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * const g = await assertMarginNotesDesktopGeometry(desktop)
 * const h = await assertMarginNotesHoverFocus(desktop)
 * const sw = await assertMarginNotesSwitches(desktop)
 * const t = await assertMarginNotesTapTargets(desktop)
 * const p = await assertMarginNotesPlainDocument(plainPage)
 * const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
 * const panel = await assertMarginNotesPhonePanel(await ctx.newPage(), { requireTapKind: true })
 * console.log(g.typography.noteScaleRatio, h.cleanedUp, sw.kindIds, t.minHeightPx, p.gutterCount, panel.panelOpenHeightPx)
 * ```
 *
 * @remarks
 * ### State, CSS Variable, and DOM Attribute Details
 *
 * - **Desktop vs phone transitions:** `attachMarginNotes()` treats `window.innerWidth < 768` or `matchMedia('(max-width: 767.98px)')` as `isPhone`. On desktop (`>= 768px`), `[data-mn-row]` uses `display: grid` (`minmax(0, var(--mn-measure)) var(--mn-gutter)`, gap `--mn-gap`), `[data-mn-sticky]` sticks at `--mn-sticky-top`, and every canonical note lives in its `[data-mn-sticky]` home with `data-mn-where="gutter"`, `tabindex="0"`, and `data-mol-id="margin-note-gutter-<id>"`. On phones (`< 768px`), active section notes move into `[data-mn-panel]` with `data-mn-where="panel"`, `tabindex="-1"`, and `data-mol-id="margin-note-panel-<id>"`; `[data-mn-panel]` toggles `data-mn-open` (`max-height: 30vh; overflow-y: auto`) when non-empty, and `documentElement` updates `--mn-bar-space` (`bar.offsetHeight + 16px`, fallback `9rem`) for `body::after` footer clearance.
 * - **Inputs and output:** `renderMarginNotes({ blocks, notes?, kinds?, align?, collision?, markLabel?, id? })` returns `{ html, switchesHtml, hasNotes }`. Blocks take `{ id, html, noteIds?, marked?, section?, targetsInHtml? }`; notes take `{ id, kind, label?, html, groupKey?, merge? }`; kinds take `{ id, label, barLabel?, defaultOn?, panel?, accent? }`. Unreferenced notes and zero-note kinds are omitted automatically (`switchesHtml` is `''` when none apply), while default-off placed kinds remain switchable and default accents (`data-mn-accent="1".."3"`) keep their declared index. Labels are escaped; pass plain text in `block.html`/`note.html` through `escapeHtml()`.
 * - **Public testing subpath (`@molecule/app-margin-notes-html/testing`):** exports `assertMarginNotesDesktopGeometry`, `assertMarginNotesHoverFocus`, `assertMarginNotesSwitches`, `assertMarginNotesSwitchToggle`, `assertMarginNotesPhonePanel`, `assertMarginNotesTapTargets`, and `assertMarginNotesPlainDocument`. All return structured measurements (typography scale, kind accents, placement, reading line, hover/focus cleanup, switch sync, tap targets, and phone panel/dismiss verification).
 * - **Inline fallback and i18n:** inline `<style>` / `<script>` helpers `marginNotesStyleTag()` and `marginNotesScriptTag()` remain available when CSP permits inline tags. Runtime CSS custom properties (`--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space`) are maintained automatically by `attachMarginNotes()`. Translates via `@molecule/app-i18n` (`@molecule/app-locales-margin-notes`); React apps use `@molecule/app-margin-notes-react`.
 * - **Manual inner-target attribute merging:** when building custom HTML outside `parseMarkdownBlocks`, merge multiple note groups and unrelated attributes idempotently with `buildMarginNotesTargetAttrs()`, `mergeMarginNotesTargetAttrs()`, `serializeMarginNotesTargetAttrs()`, or `marginNotesTargetAttrs()` instead of post-hoc string replacement:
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
 * @module
 */

export * from './client.js'
export * from './render.js'
export * from './rows.js'
export * from './styles.js'
export * from './types.js'
