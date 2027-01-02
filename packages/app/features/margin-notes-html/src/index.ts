/**
 * Framework-free reading layout with sticky desktop (`>= 768px`) margin notes, a
 * phone bottom panel, and Playwright verifiers at `@molecule/app-margin-notes-html/testing`.
 * `renderMarginNotes()` returns `{ html, switchesHtml, hasNotes }` (`[data-mn-root]`);
 * load `marginNotesCss` first on all pages and `marginNotesScript` only when `hasNotes`
 * is `true`. Defaults: `--mn-measure` `36rem`, `--mn-gutter` `18rem`, `--mn-gap` `2.5rem`,
 * `--mn-prose-size` `1.25rem`, `--mn-line-height` `1.6`, `--mn-note-scale` `0.75`,
 * `--mn-sticky-top` `1rem`, `--mn-surface` `Canvas`, `--mn-accent-1` `#2563eb`. Helpers:
 * `getMarginNotesReadingLineTop()`, `scrollMarginNotesSectionIntoView()`.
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
 * import { expect, test } from '@playwright/test'
 * import {
 *   verifyMarginNotesDesktopPage,
 *   verifyMarginNotesPhonePage,
 *   verifyMarginNotesPlainPage,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('margin notes desktop, plain, and touch phone', async ({ browser, baseURL }, testInfo) => {
 *   const desktopCtx = await browser.newContext({
 *     ...(baseURL ? { baseURL } : {}),
 *     viewport: { width: 1280, height: 900 },
 *   })
 *   let prosePx = 0
 *   try {
 *     const page = await desktopCtx.newPage()
 *     await page.goto('./posts/annotated/', { waitUntil: 'load' })
 *     await page.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const desktop = await verifyMarginNotesDesktopPage(page, {
 *       testInfo,
 *       geometry: { minCheckedNoteCount: 1 },
 *       scroll: true,
 *       checkIds: { geometry: 'CHECK 1', hoverFocus: 'CHECK 2', scroll: 'CHECK 3' },
 *     })
 *     prosePx = desktop.geometry.typography.proseFontSizePx
 *     await page.goto('./posts/plain/', { waitUntil: 'load' })
 *     const plain = await verifyMarginNotesPlainPage(page, {
 *       testInfo,
 *       expectedProseFontSizePx: prosePx,
 *       checkIds: { plain: 'CHECK 4' },
 *     })
 *     expect(plain.proseScaleMatched).toBe(true)
 *   } finally {
 *     await desktopCtx.close()
 *   }
 *
 *   const phoneCtx = await browser.newContext({
 *     ...(baseURL ? { baseURL } : {}),
 *     viewport: { width: 390, height: 844 },
 *     hasTouch: true,
 *     isMobile: true,
 *   })
 *   try {
 *     const phonePage = await phoneCtx.newPage()
 *     await phonePage.goto('./posts/annotated/', { waitUntil: 'load' })
 *     await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const phone = await verifyMarginNotesPhonePage(phonePage, {
 *       testInfo,
 *       panel: { requireTapKind: true }, // set true only when a panel: 'tap' kind is declared
 *       scroll: true,
 *       checkIds: { panel: 'CHECK 5', scroll: 'CHECK 6' },
 *     })
 *     expect(phone.panel.dismissVerified).toEqual({ secondTap: true, escape: true, dismissButton: true })
 *   } finally {
 *     await phoneCtx.close()
 *   }
 * })
 * ```
 *
 * @remarks
 * Behavioral Guarantees:
 *
 * - **CSS & script loading:** load `marginNotesCss` before site CSS on all pages; load `marginNotesScript` only when `hasNotes` is `true` (plain pages omit gutter/bar; no-JS hides bar and shows gutter inline).
 * - **Switches & phone panel (`< 768px`):** when ON, both `panel: 'follow'` and `panel: 'tap'` follow the active section; when OFF, `'follow'` hides while `'tap'` pins on tap (`data-mn-pinned`, `[data-mn-dismiss]`) and dismisses via second tap, `Escape`, or `[data-mn-dismiss]`.
 * - **Phone active section:** picks bottom-of-page row, keeps a short headed section (`height <= band`) active until its prose ends or next heading hits `top + 1`, else first heading in `[top, min(top + 140, bottom)]`, then prose crossing `top`, then last passed anchor; use `getMarginNotesReadingLineTop()` + `scrollMarginNotesSectionIntoView()`.
 * - **Canonical relocation & hover/focus:** single `[data-mn-note]` nodes move between gutter (`data-mn-where="gutter"`) and `30vh` panel (`data-mn-where="panel"`); `data-mn-notes` is whitespace-separated; target owns `data-mn-emphasis`, note owns `data-mn-tint`.
 *
 * ### Playwright Verifier Choice (`@molecule/app-margin-notes-html/testing`)
 *
 * | Verifier | Required page state | Key options | Returned measurements |
 * |---|---|---|---|
 * | `verifyMarginNotesDesktopPage` | `>= 768px`, annotated page, wait for `[data-mn-root][data-mn-attached]` | `testInfo`, `checkIds`, `geometry` (`minCheckedNoteCount`), `scroll: true`, `assets` | `geometry`, `hoverFocus`, `switches`, `tapTargets`, `assets`, `scroll`, `measurements` |
 * | `verifyMarginNotesPlainPage` | `>= 768px`, note-free page, do NOT wait for `[data-mn-attached]` | `testInfo`, `checkIds`, `expectedProseFontSizePx`, `assets` | `plain`, `proseScaleMatched`, `assets`, `measurements` |
 * | `verifyMarginNotesPhonePage` | `< 768px`, touch context (`hasTouch: true, isMobile: true`), wait for `[data-mn-root][data-mn-attached]` | `testInfo`, `checkIds`, `panel: { requireTapKind: true }` (declared tap kind only), `scroll: true`, `assets` | `panel`, `switches`, `tapTargets`, `assets`, `scroll`, `measurements` |
 *
 * Atomic helpers in `@molecule/app-margin-notes-html/testing`: `observeMarginNotesState`,
 * `assertMarginNotesRelationships`, `assertMarginNotesScrollBehavior`,
 * `assertMarginNotesDesktopGeometry`, `assertMarginNotesHoverFocus`,
 * `assertMarginNotesSwitches`, `assertMarginNotesPhonePanel`, `assertMarginNotesTapTargets`,
 * `assertMarginNotesPlainDocument`, `assertMarginNotesLinksAndAssets`.
 *
 * ### CSS Tokens
 *
 * | CSS var / contract | Default | Behavior |
 * |---|---|---|
 * | `--mn-measure` / `--mn-gutter` / `--mn-gap` | `36rem` / `18rem` / `2.5rem` | Centered prose and desktop grid (`>= 768px`) |
 * | `--mn-prose-size` / `--mn-prose-size-phone` / `--mn-line-height` | `1.25rem` / `1.125rem` / `1.6` | Shared prose typography across annotated and plain pages |
 * | `--mn-note-scale` / `--mn-panel-scale` / `--mn-sticky-top` / `--mn-surface` | `0.75` / `0.8` / `1rem` / `Canvas` | Note scale, sticky reading line (`<= 45%`), phone bar surface |
 * | `--mn-accent-1`..`3` | `#2563eb`, `#b45309`, `#047857` | Dark OS (unless `[data-theme="light"]`/`.light`) or `[data-theme="dark"]`/`.dark` |
 * | `renderMarginNotes()` | `{ html, switchesHtml, hasNotes }` | `[data-mn-root]` + `[data-mn-block="<id>"]` (no wrapper `id`); plain pages omit gutter/bar |
 *
 * ### Detailed Browser Behavior Contract
 *
 * - **Runtime CSS vars & accents:** `attachMarginNotes()` maintains `--mn-offset`, `--mn-note-offset`, `--mn-target-offset`, `--mn-bar-space` (`bar.offsetHeight + 16px`, fallback `9rem` for `body::after`), `--mn-note-accent`, and `--mn-tint-color`. Accent slots `1..3` (`data-mn-accent="1".."3"`) emit zero inline `style`; custom `kind.accent` hex or slot `> 3` emits inline `--mn-note-accent`.
 * - **Enabled vs disabled follow & tap reveal:** when a kind's switch is ON, both `panel: 'follow'` and `panel: 'tap'` follow the active reading section on phones. When OFF, `'follow'` hides completely while `'tap'` stays hidden until tapping a linked block/target (`data-mn-pinned`), revealing its note(s) alongside any ON follow notes, scrolling the target clear of the fixed bar, and showing `[data-mn-dismiss]` ("Hide notes"). Second tap, `Escape`, or `[data-mn-dismiss]` restores the note(s) to `[data-mn-home]` in gutter order and hides `[data-mn-dismiss]`. Tapping a block with zero qualifying notes never opens an empty panel.
 * - **Phone active-section geometry:** each `[data-mn-row]` anchors to its leading heading (`h1..h6`) or its `[data-mn-prose]` container for a heading-free lead. One geometry snapshot per animation frame defines `top = --mn-sticky-top` (`<= 45%`), `bottom = innerHeight - stripHeight` (never expanding panel height), `headingLimit = Math.min(top + 140, bottom)`, and `band = headingLimit - top`. Selection order is: (1) last visible row at page bottom (with 2px expansion hysteresis), (2) keep an active short headed section (`heading.top <= top + 1`, `prose.bottom - prose.top <= band`) until its prose ends (`prose.bottom <= top`) or the next heading reaches `top + 1`, (3) otherwise first visible real heading with `top <= headingLimit` (preserving heading anticipation over tall residual prose and unheaded leads), (4) section whose prose crosses `top`, (5) last passed anchor, (6) first visible section, falling back to the first row. `IntersectionObserver` only schedules geometry evaluation.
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
