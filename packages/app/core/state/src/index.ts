/**
 * Client state management interface for molecule.dev.
 *
 * Provides a unified state management API that works across different
 * state management solutions (hooks, Zustand, Redux, Jotai, etc.).
 *
 * @remarks
 * Define stores with {@link createStore} and read them through the framework hook
 * (`useStore(store)` in React / the Vue composable) — do NOT `import` zustand / redux /
 * jotai directly in a component; that couples you to one library and breaks the swap. For a
 * large store, pass a selector via the hook's options so a component re-renders only when the
 * slice it reads changes.
 *
 * - This is CLIENT/UI state — NOT the source of truth for server data. Fetch server data
 *   through the HTTP client (`@molecule/app-http`) and keep the store for UI/session state.
 * - **A server-backed value the person toggles or sets (favorite, follow, like, bookmark,
 *   rating, quantity, a setting switch) uses {@link createOptimisticValue}** (React:
 *   `useOptimisticValue` from `@molecule/app-react`). It shows each change at once, saves one
 *   change at a time in order, saves a change made during a save right after it, and goes back to
 *   the server value only when the newest change fails. Do not ignore taps while a request is
 *   pending, and do not let a refetch replace the value while a save runs.
 *   A commit containing multiple requests must call its third argument, `confirm`, after each
 *   successful request: `confirm((current) => ({ ...current, [id]: saved }))`. Return nothing
 *   after recording progress. A later rejection then rolls back only unsaved changes, and a
 *   queued intent is compared with what the server actually accepted.
 * - **{@link persistMiddleware} persists to storage — never persist a secret or auth token**
 *   there (client storage is XSS-exfiltratable; the bearer token is memory-only — see
 *   `@molecule/app-storage`). Persist only non-sensitive UI state, via the storage
 *   ABSTRACTION, never raw `localStorage`.
 * - **A state provider must be bonded before a store is accessed.** Bond either
 *   `simpleProvider` from this package (for example via `setProvider(simpleProvider)`
 *   or `setupAllDefaultBonds()` from `@molecule/app-bonds-default-react`) or a
 *   third-party bond such as `@molecule/app-state-zustand` inside `setupProviders()`.
 * - **Use {@link createLazyStore} for module-scope stores.** Calling
 *   {@link createStore} at top-level module scope runs before `setupProviders()`
 *   and throws `@molecule/app-state: No provider set` at import time. Use
 *   {@link createLazyStore} at module scope so provider resolution is deferred
 *   until the first read, write, or subscription, or call {@link createStore}
 *   after `setupProviders()` has run.
 *
 * @example
 * ```ts
 * import { createLazyStore, createStore, type Store } from '@molecule/app-state'
 * import { useStore } from '@molecule/app-react'
 *
 * // Safe at module scope — resolves the bonded provider on first use.
 * export const uiStore = createLazyStore({
 *   initialState: { sidebarOpen: false },
 * })
 *
 * // Or create eagerly inside a getter after setupProviders() has run.
 * let filterStore: Store<{ query: string }> | undefined
 * const getFilterStore = (): Store<{ query: string }> =>
 *   (filterStore ??= createStore({ initialState: { query: '' } }))
 *
 * function Sidebar() {
 *   const { sidebarOpen } = useStore(uiStore)
 *   const { query } = useStore(getFilterStore())
 *   const toggle = () => uiStore.setState({ sidebarOpen: !sidebarOpen })
 *   return { sidebarOpen, query, toggle }
 * }
 * ```
 *
 * @module
 */

export * from './async.js'
export * from './middleware.js'
export * from './optimistic.js'
export * from './provider.js'
export * from './simple-provider.js'
export * from './store.js'
export * from './types.js'
export * from './utilities.js'
