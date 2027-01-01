/**
 * Client-side routing interface for molecule.dev.
 *
 * Provides a unified routing API that works across different
 * routing libraries (React Router, Next.js, Vue Router, etc.).
 *
 * @remarks
 * Navigate and read the location through this abstraction ({@link navigate}, {@link getParams},
 * {@link getQuery}, or the framework hook) — do NOT `import` react-router / vue-router directly
 * or use `window.location` for in-app navigation; that couples you to one library and loses SPA
 * behavior.
 *
 * - **A {@link NavigationGuard} is UX, NOT security.** A client route guard only hides a screen;
 *   the REAL protection is your API checking auth + ownership on every request (see
 *   `@molecule/api-resource-user` and `@molecule/api-database` ownership rules). Never gate
 *   sensitive DATA behind a client guard alone; anyone can call the API directly or edit client
 *   state.
 * - **Never put a secret or token in a route param or query string.** URLs leak into browser
 *   history, server logs, and the `Referer` header — deliver a reset/verify token as a
 *   one-time link you validate server-side, and don't persist it client-side afterward.
 * - **In-app links come from the framework binding's `Link`** (`@molecule/app-vue`,
 *   `-solid`, `-svelte`, `-angular`; react-router's `<Link>` in React). Each one calls
 *   {@link followRouterLink}, so a modified click, a `target="_blank"` anchor or another
 *   origin is left to the browser the same way in every framework. Do not hand-write an
 *   anchor click handler that calls {@link navigate}.
 *
 * @example
 * ```ts
 * import { createBrowserRouter, setRouter, navigate, getParams, getQuery } from '@molecule/app-routing'
 *
 * // Wire the router ONCE at app startup (before any navigate/getParams call):
 * setRouter(
 *   createBrowserRouter({
 *     routes: [
 *       { path: '/', name: 'home' },
 *       { path: '/projects/:id', name: 'project', requiresAuth: true },
 *     ],
 *   }),
 * )
 *
 * // Navigate in-app (SPA — no full reload). `replace` skips a history entry.
 * navigate('/projects/42')
 * navigate('/login', { replace: true, state: { from: '/projects/42' } })
 *
 * // Read the current route's params + query string anywhere:
 * const { id } = getParams<{ id: string }>() // '42' on /projects/:id
 * const query = getQuery() // { sort: 'recent' } on ?sort=recent
 * ```
 *
 * @module
 */

export * from './consumed-search-param.js'
export * from './history-router.js'
export * from './history-state.js'
export * from './link.js'
export * from './list-route.js'
export * from './list-route-types.js'
export * from './provider.js'
export * from './route-pattern.js'
export * from './router.js'
export * from './sign-in-required.js'
export * from './types.js'
export * from './utilities.js'
