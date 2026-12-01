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
 * A sized scroll container can trigger the first `onChange` before
 * `createVirtualizer()` returns. Read the instance passed to the callback.
 * Use `setOptions({ onChange })` to replace the callback for later changes.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
