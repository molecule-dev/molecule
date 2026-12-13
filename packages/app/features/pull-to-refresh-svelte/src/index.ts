/**
 * Pull-to-refresh gesture controller and Svelte component for molecule.dev.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { PullToRefresh } from '@molecule/app-pull-to-refresh-svelte'
 *   let { reload }: { reload: () => Promise<void> } = $props()
 * </script>
 *
 * <PullToRefresh onRefresh={reload}>
 *   <div>Inbox</div>
 * </PullToRefresh>
 * ```
 *
 * @module
 */

export * from './controller.js'
export { default as PullToRefresh } from './PullToRefresh.svelte'
export * from './types.js'
