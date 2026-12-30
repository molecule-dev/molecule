/**
 * Types for URL-backed lists ({@link useListRoute}): the same types every framework's
 * `useListRoute` uses, from `@molecule/app-routing`.
 *
 * `ListRouteOptions` configures `pageSize`, `pageParam`, `path`, `filters`, `selections`,
 * `defaultSelection`, and `auth`. `ListRouteResult` exposes `page`, `pageSize`, `offset`,
 * `filters`, `selection`, `params`, `canLoad`, `status`, `redirectTo`, `href`, `navigate`,
 * `setPage`, `setFilters`, and `select`.
 *
 * @module
 */

export type {
  ListRouteAuth,
  ListRouteChange,
  ListRouteFilter,
  ListRouteOptions,
  ListRouteResult,
  ListRouteSelection,
} from '@molecule/app-routing'
