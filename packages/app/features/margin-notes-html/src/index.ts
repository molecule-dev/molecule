/**
 * Long-form reading layout with margin notes beside each paragraph as plain
 * HTML, for static sites and server-rendered pages without React.
 *
 * On desktop (`>= 768px`), the layout centers the prose column and visible
 * gutter together (`margin-inline: auto`, `max-width: calc(var(--mn-measure) +
 * var(--mn-gap) + var(--mn-gutter))`). Note-free pages center prose alone at
 * `--mn-measure`. Customize proportions via `--mn-measure`, `--mn-gap`, and
 * `--mn-gutter`; do NOT add compensating left padding or a second gutter.
 * Align page headers and `switchesHtml` independently of the reading columns.
 *
 * Include `marginNotesStyleTag()` (or `marginNotesCss`) BEFORE site CSS on
 * every reading page (annotated and plain) so both share one type scale; gate
 * only `marginNotesScriptTag()` on `layout.hasNotes`. `block.html` and
 * `note.html` are trusted HTML; escape plain text with `escapeHtml()`.
 *
 * Defaults: `align: 'row'` (use `'first-target'` for per-note target
 * alignment), `collision: 'space-targets'` (use `'stack'` to leave prose
 * spacing untouched), and `kinds[].panel: 'follow'` (use `'tap'` for notes
 * revealed individually on mobile tap).
 *
 * @example
 * ```typescript
 * import {
 *   escapeHtml,
 *   marginNotesScriptTag,
 *   marginNotesStyleTag,
 *   renderMarginNotes,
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
 *     { id: 'p0', kind: 'prompt', label: 'Prompt', html: `<p>${escapeHtml('Draft intro.')}</p>` },
 *   ],
 *   kinds: [
 *     { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
 *     { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
 *   ],
 * })
 *
 * const head = marginNotesStyleTag()
 * const body = `${layout.switchesHtml}${layout.html}${layout.hasNotes ? marginNotesScriptTag() : ''}`
 * ```
 *
 * @example
 * ```typescript
 * // Composite block with `targetsInHtml: true` and `marginNotesTargetAttrs()` plus `align: 'first-target'`.
 * import {
 *   escapeHtml,
 *   marginNotesTargetAttrs,
 *   renderMarginNotes,
 * } from '@molecule/app-margin-notes-html'
 *
 * const aiAttrs = marginNotesTargetAttrs({
 *   noteIds: ['p1'],
 *   marked: true,
 *   markLabel: 'Written with AI',
 * })
 *
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: [
 *     {
 *       id: 'sec-1-quote',
 *       section: 'sec-1',
 *       targetsInHtml: true,
 *       noteIds: ['s1', 'p1'],
 *       html: `<blockquote><p>Human quote.</p><p ${aiAttrs}>AI quote.</p></blockquote>`,
 *     },
 *   ],
 *   notes: [
 *     { id: 's1', kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml('Section summary.')}</p>` },
 *     { id: 'p1', kind: 'prompt', label: 'Prompt', html: `<p>${escapeHtml('Write the quote.')}</p>` },
 *   ],
 *   kinds: [
 *     { id: 'summary', label: 'Summaries', defaultOn: true },
 *     { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
 *   ],
 * })
 * void layout
 * ```
 *
 * @example
 * ```typescript
 * // Full static-site build helper: one post page with section summaries and provenance prompts.
 * import {
 *   escapeHtml,
 *   marginNotesCss,
 *   marginNotesScriptTag,
 *   renderMarginNotes,
 *   type MarginNote,
 *   type MarginNotesBlock,
 * } from '@molecule/app-margin-notes-html'
 *
 * interface Span { text: string; origin: 'human' | 'ai'; prompt?: string; model?: string }
 *
 * export function postBody(
 *   spans: Span[],
 *   summaries: Record<number, string>,
 *   renderBlock: (markdown: string) => string,
 * ): { body: string; switches: string } {
 *   const notes: MarginNote[] = []
 *   const promptIds = new Map<string, string>()
 *   let summaryId: string | undefined
 *   const blocks: MarginNotesBlock[] = spans.map((span, i) => {
 *     if (/^#{1,6}\s/.test(span.text) || i === 0) {
 *       summaryId = summaries[i] ? `summary-${i}` : undefined
 *       if (summaryId) {
 *         notes.push({
 *           id: summaryId,
 *           kind: 'summary',
 *           label: 'TL;DR',
 *           html: `<p>${escapeHtml(summaries[i])}</p>`,
 *         })
 *       }
 *     }
 *     const noteIds = summaryId ? [summaryId] : []
 *     if (span.origin === 'ai' && span.prompt) {
 *       let id = promptIds.get(span.prompt)
 *       if (!id) {
 *         id = `prompt-${promptIds.size}`
 *         promptIds.set(span.prompt, id)
 *         notes.push({
 *           id,
 *           kind: 'prompt',
 *           label: `Prompt · ${span.model ?? ''}`,
 *           html: `<p>${escapeHtml(span.prompt)}</p>`,
 *         })
 *       }
 *       noteIds.push(id)
 *     }
 *     return { id: `block-${i}`, html: renderBlock(span.text), noteIds, marked: span.origin === 'ai' }
 *   })
 *   const { html, switchesHtml } = renderMarginNotes({
 *     blocks,
 *     notes,
 *     kinds: [
 *       { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true },
 *       { id: 'prompt', label: 'Prompts', barLabel: 'Prompt', defaultOn: false, panel: 'tap' },
 *     ],
 *     markLabel: 'Written with AI',
 *   })
 *   void marginNotesCss
 *   void marginNotesScriptTag
 *   return { body: html, switches: switchesHtml }
 * }
 * ```
 *
 * @remarks
 * ### Layout Geometry & Custom Properties
 *
 * `marginNotesCss` selects exclusively on `data-mn-*` attributes (breakpoint
 * fixed at `768px`) and exposes these `:root` / `[data-mn-root]` variables:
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
 * ### Runtime, Alignment & Single-Node Contract
 *
 * - **Complete built-in runtime:** `marginNotesCss` and `marginNotesScript` own
 *   the desktop grid, sticky gutters, bidirectional hover/focus emphasis and
 *   tinting (`[data-mn-emphasis]` / `[data-mn-tint]`), synchronized desktop
 *   (`side`) and mobile (`bar`) `role="switch"` buttons, `IntersectionObserver`
 *   section tracking, deep-jump recovery, bottom-of-page clearance
 *   (`--mn-bar-space`), `prefers-reduced-motion`, and no-JS inline phone
 *   fallback. Do not build a parallel grid, observer, or bottom bar.
 * - **Single canonical note node:** every referenced note renders ONCE in the
 *   HTML. On phones (`< 768px`), `marginNotesScript` moves that node into
 *   `[data-mn-panel]` when active and restores its exact gutter slot on
 *   dismissal or resize. Never wrap, duplicate, or rewrite `renderMarginNotes()`
 *   output.
 * - **Alignment modes:** `align: 'row'` (default) aligns each row's sticky note
 *   stack with its opening block. `align: 'first-target'` aligns each visible
 *   note beside its first matching `[data-mn-target]` or `[data-mn-block]` and
 *   resolves collisions via `collision: 'space-targets'` (default, temporary
 *   `--mn-target-offset` spacing on distinct colliding targets) or `'stack'`
 *   (leaves prose spacing untouched and stacks colliding notes downward).
 *   Recomputes on `document.fonts.ready`, resize, visibility, switch toggles,
 *   and `ResizeObserver`; `attachMarginNotes()` returns a disposer and
 *   auto-disposes when detached.
 * - **Explicit sections & composite targets:** pass `section` on blocks for
 *   explicit section boundaries (including note-free sections). For mixed child
 *   elements inside one wrapper (`<blockquote>`, `<ul>`), set
 *   `targetsInHtml: true` and stamp children with `marginNotesTargetAttrs()`.
 * - **Defaults & safety:** set initial visibility via `kinds[].defaultOn` (never
 *   CSS/JS). `switchesHtml` is `''` when `hasNotes` is `false`. UI chrome
 *   translates via `@molecule/app-i18n` (`@molecule/app-locales-margin-notes`);
 *   escape untrusted text with `escapeHtml()`. For React apps, use
 *   `@molecule/app-margin-notes-react`.
 *
 * ### Selectors for tests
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
 * @module
 */

export * from './client.js'
export * from './render.js'
export * from './rows.js'
export * from './styles.js'
export * from './types.js'
