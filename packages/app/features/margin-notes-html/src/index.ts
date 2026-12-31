/**
 * Framework-free reading layout with sticky desktop margin notes and a phone
 * bottom panel (plain HTML + CSS + JS), plus reusable Playwright geometry
 * assertions at `@molecule/app-margin-notes-html/testing`.
 *
 * - **Assets & strict CSP:** load external `marginNotesCss` BEFORE site CSS on
 *   ALL reading pages (annotated and plain) so prose shares one scale and site
 *   CSS overrides `--mn-*`; load external `marginNotesScript` (`defer` or after
 *   `layout.html`) only when `layout.hasNotes` is `true`. Slots 1..3 emit zero
 *   inline `style`.
 * - **Responsive (`768px`), switches, and single-node DOM:** each note renders
 *   once. At `>= 768px`, desktop `switchesHtml` (`[data-mn-switches="side"]`)
 *   shows, `[data-mn-bar]` hides, annotated roots center `--mn-measure + --mn-gap + --mn-gutter`,
 *   plain roots center `--mn-measure`. At `< 768px` (`[data-mn-attached]`),
 *   `[data-mn-bar]` replaces side switches with synchronized `aria-checked`
 *   switches. Both `'follow'` and `'tap'` kinds follow the active section while
 *   ON; `'tap'` also reveals a linked note while OFF and dismisses on second
 *   tap, `[data-mn-dismiss]`, or `Escape`. Notes move into the `30vh`
 *   scrollable `[data-mn-panel]` and return on dismiss or resize `>= 768px`;
 *   `--mn-bar-space` clears `body::after`. Hover/focus sets `[data-mn-emphasis]`
 *   on notes and `[data-mn-tint]` on `[data-mn-block]`/`[data-mn-target]` prose.
 *
 * | Contract / CSS var | Default | Behavior |
 * |---|---|---|
 * | `--mn-measure` / `--mn-gutter` / `--mn-gap` | `36rem` / `18rem` / `2.5rem` | Centered prose and desktop gutter geometry |
 * | `--mn-prose-size` / `--mn-prose-size-phone` / `--mn-line-height` | `1.25rem` / `1.125rem` / `1.6` | Shared prose typography across annotated and plain pages |
 * | `--mn-note-scale` / `--mn-panel-scale` / `--mn-sticky-top` / `--mn-surface` | `0.75` / `0.8` / `1rem` / `Canvas` | Gutter/panel sizing, sticky top offset, and panel surface |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` | Dark OS (except `[data-theme="light"]`/`.light`) or `[data-theme="dark"]`/`.dark` |
 * | `align` / `collision` | `'row'` / `'space-targets'` | `align: 'first-target'` aligns beside first target; `'space-targets'` spaces distinct colliding targets (zero overlap, tight alignment); `'stack'` pushes notes down without spacing prose |
 * | Reading line | `--mn-sticky-top` (`<= 45%`) | `getMarginNotesReadingLineTop(root)` resolves `px`/`rem`/`calc()`/`clamp()`/`vh`; headed rows stay active until prose clears above it; `scrollMarginNotesSectionIntoView(row)` scrolls past previous sections |
 * | `includeLeafBlocks` | `false` | `createMarginNotesPieceAttributes` skips single-piece blocks by default (outer `[data-mn-block]` wrapper); set `true` to also emit `data-mn-target` on single-piece/inner leaf blocks with `targetsInHtml: true` |
 *
 * | Element | `data-mol-id` / selectors |
 * |---|---|
 * | root / switches | `margin-notes`, `[data-mn-root][data-mn-has-notes][data-mn-align="first-target"]`, `margin-notes-switch-<side\|bar>-<kind>` |
 * | row / target / note | `margin-notes-row-<id>`, `[data-mn-target][data-mn-notes][data-mn-marked]`, `margin-note-<gutter\|panel>-<id>`, `margin-notes-{bar,panel,dismiss}` |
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
 * // Playwright: desktop + phone touch (hasTouch: true) assertions returning structured measurements
 * import {
 *   assertMarginNotesDesktopGeometry,
 *   assertMarginNotesPhonePanel,
 *   assertMarginNotesPlainDocument,
 *   assertMarginNotesSwitchToggle,
 *   assertMarginNotesTapTargets,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * const geom = await assertMarginNotesDesktopGeometry(desktop)
 * const toggle = await assertMarginNotesSwitchToggle(desktop, 'note')
 * const targets = await assertMarginNotesTapTargets(desktop)
 * const plain = await assertMarginNotesPlainDocument(plainPage)
 * const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
 * const phone = await ctx.newPage()
 * const panel = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
 * console.log(geom.maxAlignmentDriftPx, toggle.finalChecked, targets.minHeightPx, plain.gutterCount, panel.canonicalNoteCount)
 * ```
 *
 * @remarks
 * ### Primary Contract Details
 *
 * - **Inputs and output:** `renderMarginNotes({ blocks, notes?, kinds?, align?, collision?, markLabel?, id? })` returns `{ html, switchesHtml, hasNotes }`. Blocks take `{ id, html, noteIds?, marked?, section?, targetsInHtml? }`; notes take `{ id, kind, label?, html, groupKey?, merge? }`; kinds take `{ id, label, barLabel?, defaultOn?, panel?, accent? }`. Unreferenced notes and zero-note kinds are omitted automatically (`switchesHtml` is `''` when none apply), while default-off placed kinds remain switchable and default accents (`data-mn-accent="1".."3"`) keep their declared index. Labels are escaped; pass plain text in `block.html`/`note.html` through `escapeHtml()`.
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
