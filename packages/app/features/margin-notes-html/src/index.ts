/**
 * Framework-free reading layout with sticky desktop margin notes, a phone bottom
 * panel (HTML + CSS + JS), and Playwright assertions at
 * `@molecule/app-margin-notes-html/testing`.
 *
 * | CSS var / contract | Default | Behavior |
 * |---|---|---|
 * | `--mn-measure` / `--mn-gutter` / `--mn-gap` | `36rem` / `18rem` / `2.5rem` | Centered prose and desktop grid (`>= 768px`) |
 * | `--mn-prose-size` / `--mn-prose-size-phone` / `--mn-line-height` | `1.25rem` / `1.125rem` / `1.6` | Shared prose typography across annotated and plain pages |
 * | `--mn-note-scale` / `--mn-panel-scale` / `--mn-sticky-top` / `--mn-surface` | `0.75` / `0.8` / `1rem` / `Canvas` | Note scale, sticky reading line, phone bar surface |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` | Dark OS (unless `[data-theme="light"]`/`.light`) or `[data-theme="dark"]`/`.dark` |
 * | `renderMarginNotes()` | `{ html, switchesHtml, hasNotes }` | `[data-mn-root]`: plain pages emit `switchesHtml: ''`, zero gutter/bar, never `data-mn-attached` |
 * | `/testing` verifiers | `testInfo`, `checkIds`, `minCheckedNoteCount`, `requireTapKind` | `verifyMarginNotesDesktopPage`, `verifyMarginNotesPlainPage`, `verifyMarginNotesPhonePage`, `observeMarginNotesState`, `assertMarginNotesRelationships`, `assertMarginNotesScrollBehavior` |
 *
 * - **CSS order & plain pages:** load `marginNotesCss` BEFORE site CSS on ALL pages; load `marginNotesScript` ONLY when `hasNotes` is `true` (no-JS hides bar and shows gutter inline).
 * - **Follow vs tap (`< 768px`):** when ON, both `panel: 'follow'` and `panel: 'tap'` follow the active section; when OFF, `'follow'` hides while `'tap'` reveals on tap (`data-mn-pinned`, `[data-mn-dismiss]`) and dismisses via second tap, `Escape`, or `[data-mn-dismiss]`.
 * - **Reading line, relocation & styling:** rows anchor to leading `h1..h6` or `[data-mn-prose]` (lead); `getMarginNotesReadingLineTop(root)` (`<= 45%`), `scrollMarginNotesSectionIntoView(row)`, and bottom-of-page handle scrolling. `data-mn-notes` is whitespace-separated (`[data-mn-notes~="id"]`). Canonical `[data-mn-note]` nodes move between gutter (`data-mn-where="gutter"`) and `30vh` panel (`data-mn-where="panel"`). Target hover/focus owns `data-mn-emphasis`; note hover/focus owns `data-mn-tint`.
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
 *   kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' }, { id: 'note', label: 'Notes', defaultOn: false, panel: 'tap' }],
 * })
 * ```
 *
 * @example
 * ```typescript
 * // Runnable Playwright desktop + plain + touch phone verification
 * import { expect, test } from '@playwright/test'
 * import {
 *   assertMarginNotesRelationships,
 *   observeMarginNotesState,
 *   verifyMarginNotesDesktopPage,
 *   verifyMarginNotesPhonePage,
 *   verifyMarginNotesPlainPage,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('margin notes desktop, plain, and touch phone', async ({ browser }, testInfo) => {
 *   const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
 *   try {
 *     await desktopPage.goto('/posts/annotated/', { waitUntil: 'load' })
 *     await desktopPage.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const desktop = await verifyMarginNotesDesktopPage(desktopPage, {
 *       testInfo,
 *       geometry: { minCheckedNoteCount: 1 },
 *       scroll: true,
 *       checkIds: { geometry: 'CHECK 1', hoverFocus: 'CHECK 2', scroll: 'CHECK 3' },
 *     })
 *     await assertMarginNotesRelationships(desktopPage, { expectPanelOpen: false, requireAllInGutter: true })
 *     await desktopPage.goto('/posts/plain/', { waitUntil: 'load' })
 *     const plain = await verifyMarginNotesPlainPage(desktopPage, {
 *       testInfo,
 *       expectedProseFontSizePx: desktop.geometry.typography.proseFontSizePx,
 *     })
 *     expect(plain.proseScaleMatched).toBe(true)
 *   } finally {
 *     await desktopPage.close()
 *   }
 *
 *   const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
 *   try {
 *     const phonePage = await phoneCtx.newPage()
 *     await phonePage.goto('/posts/annotated/', { waitUntil: 'load' })
 *     await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const phone = await verifyMarginNotesPhonePage(phonePage, { testInfo, panel: { requireTapKind: true }, scroll: true })
 *     expect((await observeMarginNotesState(phonePage)).canonicalNoteCount).toBe(phone.panel.canonicalNoteCount)
 *   } finally {
 *     await phoneCtx.close()
 *   }
 * })
 * ```
 *
 * @remarks
 * ### Detailed Browser Behavior Contract
 *
 * - **Runtime CSS vars & accents:** `attachMarginNotes()` maintains `--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space` (`bar.offsetHeight + 16px`, fallback `9rem` for `body::after`), `--mn-note-accent`, and `--mn-tint-color`. Accent slots `1..3` (`data-mn-accent="1".."3"`) emit zero inline `style`; custom `kind.accent` hex or slot `> 3` emits inline `--mn-note-accent`.
 * - **Enabled vs disabled follow & tap reveal:** when a kind's switch is ON, both `panel: 'follow'` and `panel: 'tap'` follow the active reading section on phones. When OFF, `'follow'` hides completely while `'tap'` stays hidden until tapping a linked block/target (`data-mn-pinned`), revealing its note(s) alongside any ON follow notes, scrolling the target clear of the fixed bar, and showing `[data-mn-dismiss]` ("Hide notes"). Second tap, `Escape`, or `[data-mn-dismiss]` restores the note(s) to `[data-mn-home]` in gutter order and hides `[data-mn-dismiss]`. Tapping a block with zero qualifying notes never opens an empty panel.
 * - **Reading-line selection, lead content & bottom-of-page:** each `[data-mn-row]` anchors to its leading heading (`h1..h6`) or its `[data-mn-prose]` container for a heading-free lead. Active selection retains a headed section while its prose still covers `--mn-sticky-top`, else picks the topmost anchor intersecting `[readingLineTop, viewportBottom - barStripHeight]`, with live-geometry fallback on deep jumps and bottom-of-page selection for short final sections.
 * - **Alignment, emphasis & tint ownership:** `align: 'row' | 'first-target'` and `collision: 'space-targets' | 'stack'` (`includeLeafBlocks: false` default on `createMarginNotesPieceAttributes`); tall multi-note desktop rows compensate `--mn-note-offset` during sticky scroll so visible downstream targets stay aligned while the leading note pins at `--mn-sticky-top`. Hovering or focusing a target sets `data-mn-emphasis` (painted note bg + shadow); hovering or focusing a note sets `data-mn-tint` + `--mn-tint-color` (painted target bg); hover and focus track independently and restore baseline styles on blur.
 * - **Canonical note queries:** query `[data-mn-note]` across `[data-mn-root]` (gutter + panel) for canonical counts; on phones (`< 768px`), active nodes move into `[data-mn-panel][data-mn-open]` (`tabindex="-1"`, `data-mol-id="margin-note-panel-<id>"`) and return to `[data-mn-sticky]` (`tabindex="0"`, `data-mol-id="margin-note-gutter-<id>"`) on dismiss or resize `>= 768px`.
 *
 * ### Manual Target Attribute Merging
 *
 * When building custom HTML outside `parseMarkdownBlocks`, merge multiple note
 * groups and unrelated attributes idempotently with `buildMarginNotesTargetAttrs()`,
 * `mergeMarginNotesTargetAttrs()`, `serializeMarginNotesTargetAttrs()`, or
 * `marginNotesTargetAttrs()` instead of post-hoc string replacement:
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
