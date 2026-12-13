/**
 * TanStack Virtual provider for the molecule virtual scroll interface.
 *
 * Implements `VirtualScrollProvider` from `@molecule/app-virtual-scroll` using
 * `@tanstack/virtual-core` for headless virtual/infinite scrolling.
 *
 * @example
 * ```typescript
 * import { createVirtualizer, setProvider } from '@molecule/app-virtual-scroll'
 * import { provider } from '@molecule/app-virtual-scroll-tanstack'
 *
 * setProvider(provider)
 *
 * function watchVisibleRows(element: HTMLElement, count: number, render: (indices: number[]) => void) {
 *   const list = createVirtualizer(element, {
 *     count,
 *     estimateSize: () => 40,
 *     onChange: (mounted) => render(mounted.getVirtualItems().map((row) => row.index)),
 *   })
 *   return () => list.destroy()
 * }
 * ```
 *
 * @remarks
 * - **Immediate mount callback.** A sized scroll container can trigger the first
 *   `onChange` before `createVirtualizer()` returns. Read the instance passed to
 *   the callback. Use `setOptions({ onChange })` to replace the callback for
 *   later changes.
 * - **Window scrolling mode & `scrollMargin`.** Pass `window` or a lazy getter
 *   `() => target` (starting at `null` and resolving to `window` or an
 *   `HTMLElement` once mounted). Window vs element observation and scrolling are
 *   resolved dynamically whenever the scroll target attaches or changes. Set
 *   `scrollMargin` to the list container's top offset (`listEl.offsetTop`) and
 *   subtract `scrollMargin` when positioning items inside the container.
 * - **Headless/jsdom tests (`initialRect` and `createTestProvider`).** Pass
 *   `initialRect: { width, height }` so rows render even when an element reports
 *   `0x0` under jsdom/happy-dom (real non-zero layout measurements automatically
 *   take precedence in browsers), or use the re-exported `createTestProvider()`
 *   from `@molecule/app-virtual-scroll` for deterministic test virtualizers.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
export type { TestVirtualScrollProviderOptions } from '@molecule/app-virtual-scroll'
export { createTestProvider } from '@molecule/app-virtual-scroll'
