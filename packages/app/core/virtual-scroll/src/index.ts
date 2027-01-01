/**
 * Virtual scroll core interface for molecule.dev.
 *
 * Provides a framework-agnostic contract for virtual/infinite scrolling
 * of large lists and grids. Bond a provider (e.g.
 * `@molecule/app-virtual-scroll-tanstack`) at startup, then use
 * {@link createVirtualizer} anywhere.
 *
 * @example
 * ```typescript
 * import { createVirtualizer } from '@molecule/app-virtual-scroll'
 *
 * const virtualizer = createVirtualizer(scrollElement, {
 *   count: 10000,
 *   estimateSize: () => 50,
 *   overscan: 5,
 * })
 *
 * const items = virtualizer.getVirtualItems()
 * const totalSize = virtualizer.getTotalSize()
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Pin a snapshot (`asOf` / `before`) across paged reads:** capture `asOf` from
 *   page 0 and pass `before=asOf` on every later page so new inserts never shift
 *   offsets, duplicate or skip rows, or mutate `total` under the scrollbar.
 * - **Deterministic tie-breaking:** server offset-paged queries must use a total
 *   order with a unique tiebreaker (e.g. `ORDER BY created_at DESC, id DESC`),
 *   never a non-unique timestamp alone.
 * - **Discard stale pages on query change or unmount:** attach an `AbortController`
 *   signal per page request, abort in-flight fetches and clear cached pages plus
 *   `asOf` on filter/sort/query change or unmount, and ignore late responses.
 * - **Headless geometry & `onChange`:** bond a provider before `createVirtualizer()`,
 *   render only `getVirtualItems()` at `item.start` inside a `getTotalSize()` spacer,
 *   re-render on `onChange`, call `setCount()` in place, and pass `initialRect` in tests.
 *
 * ### Notes
 *
 * - **Bond a provider before the first `createVirtualizer()` call:** the core has
 *   no fallback and throws when nothing is bonded. Wire it once at app startup
 *   (e.g. `@molecule/app-virtual-scroll-tanstack`), never inside components.
 * - **This core is HEADLESS: the app owns all rendering.** The instance returns
 *   geometry only. Render: (1) a scroll container with a constrained height and
 *   `overflow: auto`; (2) an inner spacer element sized to `getTotalSize()`;
 *   (3) ONLY the rows from `getVirtualItems()`, each absolutely positioned at
 *   `item.start` (a dynamic pixel offset, one of the few legitimate inline
 *   styles; all other styling stays on `getClassMap()`/`cm.*`, all text on `t()`).
 *   Rendering every row, or skipping the positioning, produces the overlap /
 *   blank-gap bugs the E2E checklist below catches.
 * - **Re-render on `onChange`.** The instance mutates internally as the user
 *   scrolls: pass `onChange: () => rerender()` (or your framework's subscription
 *   equivalent) or the visible window never updates.
 * - For infinite scroll call `setCount(newTotal)` after appending data (never
 *   recreate the virtualizer, which resets scroll). For variable-height rows,
 *   wire `measureElement(el)` on each rendered item.
 * - **Window scrolling mode & `scrollMargin`.** Pass `window` (or a lazy getter
 *   `() => (mounted ? window : null)`) as `scrollElement` to virtualize against
 *   the page viewport instead of an inner scroll box. Supply `scrollMargin` set
 *   to the list container's vertical offset from the top of the document
 *   (`listEl.offsetTop`), and subtract `scrollMargin` when positioning each row
 *   (`item.start - scrollMargin`). Window vs element mode is resolved lazily so
 *   a ref/getter that starts as `null` switches into window mode as soon as it
 *   resolves to `window`.
 * - **Testing & SSR (`initialRect` and {@link createTestProvider}).** Headless
 *   DOM test environments (jsdom, happy-dom) have no layout engine and report
 *   `0x0` element rects, which causes a real virtualizer to return `[]`. Pass
 *   `initialRect: { width, height }` so rows render before real layout
 *   measurements arrive (and whenever an element reports `0x0`), or bond
 *   `setProvider(createTestProvider({ viewport: { width, height } }))` in unit
 *   tests for a deterministic virtualizer that computes visible rows without DOM
 *   layout measurements.
 *
 * @e2e
 * Integration checklist: drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix, not a skip:
 * - [ ] A large list (hundreds+ of items) renders immediately, and only a window
 *   of rows exists in the DOM (row-element count stays far below the total).
 * - [ ] Scrolling far down (middle and end of the list) shows the CORRECT items
 *   for that position, with no blank gaps, duplicated rows, or overlaps.
 * - [ ] The scrollbar reflects the full list size (jumping to the end reaches the
 *   last item, not a truncated tail).
 * - [ ] With variable-height content, fast scrolling then stopping settles with
 *   no overlap and no jitter.
 * - [ ] If wired to infinite loading, reaching the bottom loads and appends the
 *   next batch seamlessly (no scroll-position jump back to top).
 *
 * @module
 */

export * from './provider.js'
export * from './test-provider.js'
export * from './types.js'
