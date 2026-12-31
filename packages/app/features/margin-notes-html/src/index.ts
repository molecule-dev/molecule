/**
 * Framework-free reading layout with sticky desktop margin notes and a phone
 * bottom panel (plain HTML + CSS + JS).
 *
 * - **Assets & strict CSP:** load external `marginNotesCss` BEFORE site CSS on
 *   ALL reading pages (annotated and plain) so prose shares one scale and site
 *   CSS overrides `--mn-*`; load `marginNotesScript` (`defer` or after
 *   `layout.html`) only when `layout.hasNotes` is `true`. Slots 1..3 emit zero
 *   inline `style`.
 * - **Responsive (`768px`) & single-node DOM:** each note renders once. At
 *   `>= 768px`, annotated roots center `--mn-measure + --mn-gap + --mn-gutter`,
 *   plain roots center `--mn-measure`, side switches show, `[data-mn-bar]` hides,
 *   and `align: 'first-target'` aligns beside the first target (`collision`:
 *   `'space-targets'` default or `'stack'`). At `< 768px` (`[data-mn-attached]`),
 *   `panel: 'follow'` tracks scroll, `panel: 'tap'` opens on tap, notes move
 *   into `[data-mn-panel]` and return on dismiss (2nd tap, `[data-mn-dismiss]`,
 *   `Escape`) or resize `>= 768px`; `--mn-bar-space` clears `body::after`. No-JS
 *   shows default-on notes inline.
 * - **Phone reading-line geometry:** observes each row's first `h1..h6` (or
 *   `[data-mn-prose]` for heading-free leads) in `[topPad, innerHeight - barStripHeight]`,
 *   `topPad = getMarginNotesReadingLineTop(root)` (`--mn-sticky-top`, clamped
 *   `<= 45%`, supports `calc()`/`clamp()`/`vh`). Set `calc(var(--header-height) + 1rem)`
 *   for sticky headers or `1rem`..`1.5rem` for non-sticky headers; call
 *   `scrollMarginNotesSectionIntoView(rowOrHeading)` to scroll past a lead.
 *
 * | CSS var | default |
 * |---|---|
 * | `--mn-measure` / `--mn-gutter` / `--mn-gap` | `36rem` / `18rem` / `2.5rem` |
 * | `--mn-prose-size` / `--mn-line-height` / `--mn-note-scale` | `1.25rem` / `1.6` / `0.75` |
 * | `--mn-sticky-top` / `--mn-surface` | `1rem` / `Canvas` |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` (auto dark) |
 *
 * | Element | `data-mol-id` / selectors |
 * |---|---|
 * | root | `margin-notes`, `[data-mn-root][data-mn-has-notes][data-mn-align="first-target"]` |
 * | switches | `margin-notes-switches-<side\|bar>`, `margin-notes-switch-<side\|bar>-<kind>`, `[aria-checked]` |
 * | row / target | `margin-notes-row-<id>`, `margin-notes-block-<id>`, `[data-mn-target][data-mn-notes][data-mn-marked]` |
 * | note / bar | `margin-note-<gutter\|panel>-<id>`, `margin-notes-{bar,panel,dismiss}`, `[data-mn-open]` |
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
 * // Playwright: desktop hover/focus + phone touch (hasTouch: true) geometry
 * import { getMarginNotesReadingLineTop, scrollMarginNotesSectionIntoView } from '@molecule/app-margin-notes-html'
 *
 * await desktop.click('[data-mn-switches="side"] [data-mn-kind="note"]')
 * await desktop.hover('[data-mn-target][data-mn-notes~="n0"]')
 * await expect(desktop.locator('[data-mn-note="n0"]')).toHaveAttribute('data-mn-emphasis', '')
 *
 * const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
 * const phone = await ctx.newPage()
 * await phone.evaluate(() => {
 *   scrollMarginNotesSectionIntoView(document.querySelectorAll<HTMLElement>('[data-mn-row]')[1]!)
 *   return getMarginNotesReadingLineTop(document.querySelector<HTMLElement>('[data-mn-root]')!)
 * })
 * await phone.tap('[data-mn-target][data-mn-notes~="n0"]')
 * await expect(phone.locator('[data-mn-panel][data-mn-open] [data-mn-note="n0"]')).toBeVisible()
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
