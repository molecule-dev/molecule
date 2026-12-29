/**
 * Long-form reading layout with notes beside each paragraph, as plain HTML,
 * for static sites and server-rendered pages that have no React.
 *
 * `renderMarginNotes()` renders each canonical referenced note ONCE in the HTML
 * (zero duplicate DOM nodes): on desktop a prose column with a sticky gutter
 * column beside it, each note lined up with its section (or with its first
 * matching target element when `align: 'first-target'` is enabled); on phones
 * without JS each section's default-on notes read inline beneath its prose;
 * with `marginNotesScript`, a fixed bottom bar moves the active section's
 * single note element(s) into the panel and restores them to their original
 * gutter positions on resize or dismissal. Pass `section` on blocks for
 * explicit section boundaries (including empty sections). `marginNotesCss`
 * styles it. For React apps, use `@molecule/app-margin-notes-react`.
 *
 * ## Styling & DOM Hooks
 *
 * Include `marginNotesCss` (or `marginNotesStyleTag()`) BEFORE your site CSS on
 * every layout page (annotated and plain) so both share one type scale; gate only
 * `marginNotesScriptTag()` on `layout.hasNotes`. Breakpoint is fixed at `768px`.
 *
 * **CSS custom properties (`:root` or `[data-mn-root]`):**
 * - `--mn-measure` (`36rem`): prose column max-width.
 * - `--mn-gutter` (`18rem`): desktop notes column width.
 * - `--mn-gap` (`2.5rem`): gap between prose and gutter columns.
 * - `--mn-prose-size` (`1.25rem`) / `--mn-prose-size-phone` (`1.125rem`): prose font size (desktop / `< 768px`).
 * - `--mn-line-height` (`1.6`): prose line height.
 * - `--mn-note-scale` (`0.75`) / `--mn-panel-scale` (`0.8`): note text scale relative to prose (desktop gutter / mobile panel).
 * - `--mn-accent-1` (`#2563eb`, dark `#60a5fa`), `--mn-accent-2` (`#b45309`, dark `#f59e0b`), `--mn-accent-3` (`#047857`, dark `#34d399`): default kind colors by position (or override per kind via `kinds[].accent`).
 * - `--mn-sticky-top` (`1rem`): sticky gutter offset and phone reading line (set to your fixed header height).
 * - `--mn-surface` (`Canvas`): mobile bottom bar background.
 * - Runtime variables set automatically by `renderMarginNotes()` / `attachMarginNotes()`: `--mn-note-accent` (inline kind color on `[data-mn-note]` and `[data-mn-switch]`), `--mn-tint-color` (inline tint color on active `[data-mn-block]`/`[data-mn-target]`), `--mn-offset` (`[data-mn-sticky]` top offset), `--mn-note-offset` (per-note `margin-top` in `first-target` mode), `--mn-target-offset` (temporary `margin-top` on `[data-mn-target-spaced]`), and `--mn-bar-space` (`9rem` fallback, set on `documentElement` for mobile `body::after` clearance).
 *
 * **Key `data-mn-*` DOM selectors & tint behavior:**
 * - `[data-mn-root]` (plus `[data-mn-has-notes]`, `[data-mn-attached]`, `[data-mn-align="first-target"]`, `[data-mn-collision="stack"]`): layout container (`max-width: var(--mn-measure)` alone, or `calc(var(--mn-measure) + var(--mn-gap) + var(--mn-gutter))` when `[data-mn-has-notes]`).
 * - `[data-mn-row="<rowId>"]` (with `[data-mn-section]`, `[data-mn-row-notes]`): 2-column desktop grid row holding `[data-mn-prose]` and `[data-mn-gutter]` > `[data-mn-sticky]`.
 * - `[data-mn-prose]`: left prose column inside each row.
 * - `[data-mn-block]` (and inner `[data-mn-target]` when `targetsInHtml: true`): prose block carrying `[data-mn-notes]`, `[data-mn-marked]`/`[data-mn-mark]`, `[data-mn-pinned]` (mobile tap pin), and `[data-mn-target-spaced]`.
 * - `[data-mn-note="<noteId>"]` (with `[data-mn-kind]`, `[data-mn-where="gutter" | "panel"]`, `[data-mn-home="<rowId>"]`, `hidden`, `[data-mn-note-label]`, `[data-mn-note-body]`): single canonical note `<aside>` moved between gutter and mobile `[data-mn-panel]` (`[data-mn-open]`).
 * - Hover/focus emphasis and tint: hovering or focusing a `[data-mn-block]`/`[data-mn-target]` sets `[data-mn-emphasis]` on its linked gutter `[data-mn-note]` (`16%` tint + shadow). Hovering or focusing a visible gutter `[data-mn-note]` (`[data-mn-where="gutter"]`) sets `[data-mn-tint]` and `--mn-tint-color` directly on the prose `[data-mn-block]` (or `[data-mn-target]`) element itself (`10%` `color-mix` background with `0.25rem` radius, not on `[data-mn-prose]` or inner `<p>` elements).
 *
 * **Choosing `align: 'row'` vs `align: 'first-target'`:**
 * - Use `align: 'row'` (default) when each row/section has one summary or one shared note group that should start level with the section's opening block and stay sticky while the whole section scrolls.
 * - Use `align: 'first-target'` when a row/section contains multiple blocks (or `targetsInHtml: true` inner targets) linked to different notes (for example, a section summary plus per-paragraph provenance notes): each visible note aligns beside its first matching target. Pair with `collision: 'space-targets'` (default: adds temporary top spacing to colliding distinct targets so notes stay level with zero overlap) or `collision: 'stack'` (keeps prose spacing untouched and stacks colliding notes downward).
 *
 * ## Interactions
 *
 * `marginNotesCss` and `marginNotesScript` implement the complete desktop and
 * mobile interaction runtime (no custom JS controller, `IntersectionObserver`,
 * or mobile panel script is needed):
 * - **Follow vs. tap panel kinds (`kinds[].panel`):** `'follow'` (default)
 *   tracks reading position in the mobile bottom panel whenever its switch is
 *   ON. `'tap'` reveals an individual note when its block or `[data-mn-target]`
 *   is tapped (or activated with Enter/Space) even while its switch is OFF,
 *   follows the active section when its switch is ON, and dismisses on a second
 *   tap, "Hide notes", or `Escape`. Empty pinned blocks with zero qualifying
 *   notes never open a dismissal-only panel.
 * - **Section anchor observation & topmost-visible tracking:** observes each
 *   section's opening heading (or prose container for a heading-free lead)
 *   using `IntersectionObserver` clipped by `--mn-sticky-top` (resolved through
 *   browser layout so CSS `calc(...)`, nested custom properties, `clamp(...)`,
 *   viewport units, and responsive media-query changes all work, rebuilding the
 *   observer on resize) and the mobile switch strip height, selecting the
 *   topmost visible section in document order.
 * - **Deep-jump recovery, bottom-of-page & empty sections:** recovers the
 *   active section after scroll jumps that skip past every anchor, selects
 *   visible short final sections at the bottom of the page, and clears and
 *   closes `[data-mn-panel]` in sections with no active notes.
 * - **Canonical single-node movement & clearance:** moves each active
 *   section's single canonical `[data-mn-note]` node into `[data-mn-panel]`
 *   and restores exact gutter order on dismissal or resize to desktop. A
 *   `ResizeObserver` (plus `transitionend`) measures `[data-mn-bar]` and sets
 *   `--mn-bar-space` so `body::after` reserves end-of-page clearance for both
 *   closed and open panels.
 * - **Accessibility & motion:** synchronizes desktop (`side`) and mobile
 *   (`bar`) `role="switch"` toggles, tracks hover and keyboard focus
 *   independently without clobbering, respects `prefers-reduced-motion: reduce`,
 *   and falls back cleanly to inline default-on notes when JavaScript is absent.
 *
 * @example
 * ```typescript
 * // Follow + tap kinds together: summaries follow reading position while prompts
 * // start off, open on paragraph tap, follow when switched on, and dismiss on second tap.
 * import {
 *   escapeHtml,
 *   marginNotesCss,
 *   marginNotesScriptTag,
 *   marginNotesStyleTag,
 *   renderMarginNotes,
 * } from '@molecule/app-margin-notes-html'
 *
 * const layout = renderMarginNotes({
 *   align: 'first-target',
 *   blocks: [
 *     { id: 'b0', section: 'intro', html: '<h2>Overview</h2>', noteIds: ['s0'] },
 *     { id: 'b1', section: 'intro', html: '<p>Drafted paragraph.</p>', noteIds: ['s0', 'p0'], marked: true },
 *     { id: 'b2', section: 'plain', html: '<h2>Plain section</h2><p>No notes here.</p>' },
 *   ],
 *   notes: [
 *     { id: 's0', kind: 'summary', label: 'TL;DR', html: `<p>${escapeHtml('Section summary.')}</p>`, groupKey: 's0' },
 *     { id: 'p0', kind: 'prompt', label: 'Prompt', html: `<p>${escapeHtml('Draft the opening paragraph.')}</p>`, merge: false },
 *   ],
 *   kinds: [
 *     { id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true, panel: 'follow' },
 *     { id: 'prompt', label: 'Prompts', barLabel: 'Prompt', defaultOn: false, panel: 'tap' },
 *   ],
 *   markLabel: 'Written with AI',
 * })
 * // Always include marginNotesStyleTag() (or external marginNotesCss) on EVERY layout
 * // page so annotated and note-free pages share one type scale; gate only the script on hasNotes.
 * // Site CSS can set `--mn-sticky-top: calc(var(--header-height) + 1.25rem)` for a sticky header.
 * const headExtra = marginNotesStyleTag()
 * const bodyEndExtra = layout.hasNotes ? marginNotesScriptTag() : ''
 * const doc = `${headExtra}${layout.switchesHtml}${layout.html}${bodyEndExtra}`
 * void marginNotesCss
 * void doc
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
 * // spans: one per top-level markdown block, in page order (e.g. provenance.json).
 * // summaries: TL;DR text keyed by the index of the span that starts each section.
 * // renderBlock: your sanitized markdown renderer, one block -> HTML.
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
 *       // A new section: its summary covers every block until the next heading.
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
 *   return { body: html, switches: switchesHtml }
 * }
 *
 * // In the page template: the switches under the title, the body, then the
 * // stylesheet (once, BEFORE your site CSS so your own rules win a tie) and
 * // the script (once, end of <body>):
 * //   <header><h1>...</h1>${switches}</header>${body}${marginNotesScriptTag()}
 * //   fs.writeFileSync('dist/styles.css', marginNotesCss + siteCss)
 * ```
 *
 * @remarks
 * ### Runtime contract
 *
 * - **Exports:** `marginNotesCss` and `marginNotesScript` are ready-to-emit
 *   strings; `marginNotesStyleTag()` and `marginNotesScriptTag()` return
 *   `<style>` / `<script>` tags. Do not inspect or replace them with custom JS/CSS.
 * - **Styling (`--mn-*`):** load `marginNotesCss` BEFORE site CSS on every
 *   layout page (gate only the script on `hasNotes`). Override `--mn-measure`,
 *   `--mn-gutter`, `--mn-gap`, `--mn-prose-size`, `--mn-prose-size-phone`,
 *   `--mn-line-height`, `--mn-note-scale`, `--mn-panel-scale`, `--mn-sticky-top`,
 *   `--mn-accent-1..3`, and `--mn-surface`. Breakpoint is fixed at `768px`.
 * - **Selectors (`data-mn-*`):** `[data-mn-root]`, `[data-mn-row]`,
 *   `[data-mn-block]`, `[data-mn-target]`, `[data-mn-note]`, `[data-mn-switch]`,
 *   `[data-mn-panel]`, `[data-mn-bar]`, `[data-mn-dismiss]`.
 * - **Interactions:** built-in bidirectional hover/focus emphasis and tinting,
 *   keyboard focus, synchronized desktop/mobile `role="switch"` toggles, mobile
 *   follow/tap bottom panel (moving single canonical note nodes, second-tap/Escape
 *   dismissal), and no-JS inline phone fallback.
 * - **Alignment:** `align: 'row'` aligns each row's sticky stack to its opening
 *   block; `align: 'first-target'` aligns each visible note to its first target
 *   and resolves dense collisions via `collision: 'space-targets'` (default:
 *   spaces colliding distinct targets so notes stay level with zero overlap) or
 *   `'stack'` (leaves prose compact and stacks colliding notes downward).
 * - **Safety:** escape plain text with `escapeHtml()`; pass only sanitized HTML
 *   in `block.html` and `note.html`.
 *
 * - **Desktop alignment modes (`align: 'row'` vs `align: 'first-target'`):**
 *   - Default (`align: 'row'`): `attachMarginNotes()` measures the first content
 *     element inside each row's opening `[data-mn-block]` (descending through
 *     bare `<div>` / `<span>` wrappers) and sets `--mn-offset` on
 *     `[data-mn-sticky]` so the note stack starts level with the first line of
 *     the section.
 *   - Per-note alignment (`align: 'first-target'`): `renderMarginNotes()` emits
 *     `data-mn-align="first-target"` on `[data-mn-root]` (and
 *     `data-mn-collision="stack"` when `collision: 'stack'` is selected). On
 *     desktop viewports (`>= 768px`), `attachMarginNotes()` locates the first
 *     target element in each row referencing each visible note's ID
 *     (`[data-mn-target][data-mn-notes]` or `[data-mn-block][data-mn-notes]`,
 *     descending past bare wrapper divs, falling back to the row's first
 *     `[data-mn-block]`). Visible notes are stably ordered by their measured
 *     first-target vertical position (using original DOM order as tie-breaker)
 *     before collision handling so an earlier target is never pushed below a
 *     later one. The first visible note sets `--mn-offset` on `[data-mn-sticky]`
 *     (so sticky positioning stays flush with `--mn-sticky-top` when scrolled),
 *     and subsequent visible notes receive `--mn-note-offset` (`margin-top`)
 *     values with at least the sticky container's computed `row-gap` / `gap`
 *     (fallback `12px`) so notes never overlap. In default
 *     `collision: 'space-targets'` mode, when a distinct later target block
 *     starts above the previous visible note's bottom plus gap, the target
 *     receives temporary `[data-mn-target-spaced]` / `--mn-target-offset` top
 *     spacing so the target and its note remain tightly aligned; notes sharing
 *     the same target element stack cleanly with the gutter gap. In
 *     `collision: 'stack'` mode, prose spacing stays untouched and colliding
 *     notes stack downward. Hidden notes and target offsets clear automatically
 *     on switch toggles, mobile viewports (`< 768px`), and disposal.
 *   - Dynamic recomputation and lifecycle: `first-target` alignment recomputes
 *     on `document.fonts.ready`, `window.resize`, `document.visibilitychange`,
 *     media-query breakpoint changes, switch toggles, and `ResizeObserver`
 *     notifications on rows, prose containers, and notes. `attachMarginNotes()`
 *     returns a disposal callback (and auto-disposes when the root detaches)
 *     that removes all listeners including external switches, disconnects
 *     observers, cancels pending animation frames and timers, and clears
 *     `data-mn-attached` for clean reattachment.
 *   - Mobile / narrow viewports (`< 768px`): all `--mn-offset` and
 *     `--mn-note-offset` inline values are reset so the mobile bottom panel and
 *     no-JS inline presentation are completely unaffected.
 * - **Single-node guarantee (do NOT wrap or rewrite the HTML):** every
 *   canonical referenced note renders ONCE in the DOM (never duplicated into
 *   the bottom panel). On phones, `marginNotesScript` moves that exact element
 *   into `[data-mn-panel]` when active and restores it to its original gutter
 *   slot on resize or dismissal. Never parse/rewrite `renderMarginNotes()`
 *   output or inject synthetic scroll-anchor elements into prose.
 * - **Explicit section boundaries:** pass `section: '<id>'` on blocks to group
 *   a section into one row (even sections with no notes) without creating dummy
 *   notes.
 * - **Mandatory stylesheet for every layout page (`hasNotes` gates only the script):**
 *   every page rendered with `renderMarginNotes()` emits `[data-mn-root]`, whose prose
 *   font size (`--mn-prose-size`), line height (`--mn-line-height`), and reading measure
 *   (`--mn-measure`) come from `marginNotesCss`. Always include `marginNotesStyleTag()`
 *   (or link an emitted stylesheet containing `marginNotesCss`) BEFORE your site CSS on
 *   BOTH annotated and note-free pages. Gate only `marginNotesScriptTag()` on `layout.hasNotes`.
 * - **Composite blocks with inner targets (`targetsInHtml: true`):** when one
 *   block's HTML wraps multiple child elements with different note links (such
 *   as mixed paragraphs inside a `<blockquote>` or items inside a `<ul>`), set
 *   `targetsInHtml: true` on the block and stamp child elements with
 *   `marginNotesTargetAttrs({ noteIds, marked, markLabel })` (emitting
 *   `data-mn-target data-mn-notes="<ids>" tabindex="0"`, `data-mn-marked`, and
 *   `aria-description` when `markLabel` is set). The outer block wrapper still
 *   anchors the row and places `block.noteIds` in the gutter without duplicating
 *   focusable attributes, and consecutive-note merging keeps embedded
 *   `data-mn-notes` IDs synchronized automatically.
 * - **Do NOT hand-build any of it:** no grid of your own, no hover, scroll or
 *   IntersectionObserver script, no margin dots, no bottom bar, no switch
 *   markup or toggle state. `renderMarginNotes` + `marginNotesCss` +
 *   `marginNotesScript` are all of it.
 * - **Put `switchesHtml` where the page's toggles go** (e.g. centred under the
 *   title). It is `''` when no block has a note (then there is no gutter, no
 *   bar, and nothing to toggle, and the prose is centred at the reading
 *   measure). At phone width the side switches are hidden and the bar's
 *   switches are the only ones: never render a second set yourself.
 * - **Defaults live in `kinds[].defaultOn`, not in CSS or a script:** a
 *   default-off kind's notes are rendered with the `hidden` attribute and its
 *   switches read `aria-checked="false"` in the HTML.
 * - **One block per top-level markdown block** (paragraph, heading, list,
 *   code), each with a stable `id`; ONE note per prompt or per section summary,
 *   its id in the `noteIds` of every block it covers (it shows once, beside
 *   the first). Consecutive blocks with the same `noteIds` form one row.
 * - Kinds are told apart by colour alone (same font, same size): each kind
 *   gets `--mn-accent-<position>` or its own `accent`. A note's `label` is a
 *   small uppercase line above it (e.g. `TL;DR`, `Prompt · <model>`).
 * - `html` on blocks and notes is inserted as is: pass HTML from your own
 *   renderer, and escape any plain text you put in it (`escapeHtml`).
 * - Style by overriding the `--mn-*` custom properties (see `marginNotesCss`):
 *   measure, gutter, prose size, note scale, accents, and `--mn-sticky-top`
 *   (set it to your sticky header's height). The stylesheet selects on
 *   `data-mn-*` attributes only.
 * - `renderMarginNotes` runs anywhere (Node at build time, a server, a
 *   browser); the script needs a browser. UI strings (switch group, notes
 *   landmark, phone panel, "Hide notes") come from `@molecule/app-i18n` with
 *   the keys of `@molecule/app-locales-margin-notes`; kind labels, note
 *   labels and `markLabel` are yours to translate.
 * - One layout per page by default; give each an `id` if you render more.
 * - **Order the stylesheet BEFORE your site's CSS.** Its rules are plain
 *   attribute selectors, so whichever sheet comes last wins a tie: put
 *   `marginNotesCss` first and your overrides (tokens or rules) after it.
 *
 * ### Styling & CSS variables
 *
 * `marginNotesCss` selects exclusively on `data-mn-*` attributes and exposes
 * these `:root` / `[data-mn-root]` custom properties (mobile breakpoint fixed
 * at `768px`):
 *
 * | property | default | purpose |
 * |---|---|---|
 * | `--mn-measure` | `36rem` | prose column width |
 * | `--mn-gutter` | `18rem` | desktop notes column width |
 * | `--mn-gap` | `2.5rem` | space between prose and gutter |
 * | `--mn-prose-size` / `--mn-prose-size-phone` | `1.25rem` / `1.125rem` | prose font size |
 * | `--mn-line-height` | `1.6` | prose line height |
 * | `--mn-note-scale` / `--mn-panel-scale` | `0.75` / `0.8` | note text scale (desktop / phone) |
 * | `--mn-accent-1`, `--mn-accent-2`, `--mn-accent-3` | `#2563eb`, `#b45309`, `#047857` | kind colors (auto dark-mode overrides) |
 * | `--mn-sticky-top` | `1rem` | sticky gutter offset and phone reading line (set to your fixed header height) |
 * | `--mn-surface` | `Canvas` | phone bottom bar background |
 * | `--mn-offset` | `0px` (runtime) | top offset set on `[data-mn-sticky]` by `attachMarginNotes` |
 * | `--mn-note-offset` | `0px` (runtime) | per-note extra vertical offset set on `[data-mn-note]` in `align: 'first-target'` mode |
 * | `--mn-target-offset` | unset (runtime) | temporary top spacing set on `[data-mn-target-spaced]` elements in `align: 'first-target'` with `collision: 'space-targets'` |
 * | `--mn-bar-space` | `9rem` (runtime) | bottom document padding reserved for the fixed mobile bar |
 *
 * ### Browser Behavior (Switches, Alignment, and Mobile Panel)
 *
 * Include `marginNotesScriptTag()` once at the end of `<body>` (no custom JS
 * controller needed):
 * - Synchronizes desktop `[data-mn-switches="side"]` and mobile `[data-mn-switches="bar"]`
 *   `role="switch"` buttons (`aria-checked`) and tracks active kind visibility in memory
 *   for the current page session. Toggling a switch immediately recalculates
 *   `first-target` note positions on desktop.
 * - Hovering or keyboard-focusing a `[data-mn-block]` or `[data-mn-target]`
 *   highlights linked notes independently (`hover` and `focus` never clobber
 *   each other); clicking or tapping on mobile pins that target's notes
 *   alongside its section's active `follow` notes (even when `data-mn-notes`
 *   lists only its `panel: 'tap'` note), supports second-tap dismissal even
 *   while a tap-kind switch is ON, preserves the pinned note if `reveal()`
 *   scrolls inside the same section, and supports `[data-mn-dismiss]` ("Hide
 *   notes") and `Escape` dismissal.
 * - On mobile viewports (`< 768px`), resets desktop `--mn-offset` and
 *   `--mn-note-offset` styles, moves each active section's single canonical
 *   `[data-mn-note]` element from its gutter slot into `[data-mn-panel]`
 *   (tracking scroll relative to `--mn-sticky-top`), and restores exact
 *   original gutter order on resize to desktop or dismissal. Without JS,
 *   default-on notes remain visible inline beneath their section.
 *
 * ### Selectors for tests
 *
 * Every piece carries a `data-mol-id` (placement is `side` for desktop
 * switches and `bar` for the mobile bar):
 *
 * | Element | `data-mol-id` | also |
 * |---|---|---|
 * | the layout root | `margin-notes` | `[data-mn-root]`, `[data-mn-align="first-target"]` when enabled |
 * | a switch group | `margin-notes-switches-<placement>` | `[data-mn-switches]` |
 * | one switch (the button to click) | `margin-notes-switch-<placement>-<kind>` | `[data-mn-switch][data-mn-kind=<kind>]`, `aria-checked` |
 * | a row | `margin-notes-row-<blockId>` | `[data-mn-row]` |
 * | a block | `margin-notes-block-<blockId>` | `[data-mn-block]`, `[data-mn-notes]` |
 * | an inner target (`targetsInHtml`) | (caller element) | `[data-mn-target]`, `[data-mn-notes]`, `[data-mn-marked]` |
 * | a note | `margin-note-<gutter\|panel>-<noteId>` | `[data-mn-note]`, `hidden` when off |
 * | the mobile bar / its panel | `margin-notes-bar` / `margin-notes-panel` | `[data-mn-open]` when showing notes |
 * | "Hide notes" | `margin-notes-dismiss` | shown while a block is pinned |
 *
 * At mobile width (`< 768px`), the `side` switches are hidden: click the `bar` ones.
 *
 * @module
 */

export * from './client.js'
export * from './render.js'
export * from './rows.js'
export * from './styles.js'
export * from './types.js'
