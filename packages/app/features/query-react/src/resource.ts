/**
 * One API resource on the shared query cache. `createQueryResource` is framework-neutral, so it
 * lives in `@molecule/app-query` (with its full documentation); this package re-exports it so
 * React pages import it next to `useQuery` and `QueryContent`.
 *
 * `QueryResource<T, Create, Update>` exposes viewer-scoped query-option builders (`list`,
 * `listPage` returning `QueryOptions<Page>`, and nullable `detail(viewer, id)` returning
 * `QueryOptions<T | null> | null`) plus promise-returning writes (`create`, `update`, `remove`,
 * `toggle`, `refresh`) that update detail caches, invalidate `[name, viewer, 'list']`, and
 * refetch tracked lists for `viewer`.
 *
 * @module
 */

export type {
  QueryResource,
  QueryResourceConfig,
  ResourceHttp,
  ResourceResponse,
} from '@molecule/app-query'
export { createQueryResource } from '@molecule/app-query'
