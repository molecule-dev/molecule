/**
 * Multi-tenancy provider for molecule.dev (`@molecule/api-multi-tenancy-schema`).
 *
 * Implements the `TenancyProvider` interface as a request-scoped tenant-context
 * tracker: an active-tenant context (`AsyncLocalStorage`), an in-process tenant
 * registry, and header-based tenant resolution (`x-tenant-id` by default).
 * Despite the package name it does NOT create or select database schemas and
 * does NOT scope queries: it provides tenant CONTEXT, not data isolation. The
 * application must isolate its own data from `getTenant()`; see the remarks for
 * what "schema" does and does not mean here.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Verify membership before tenant context:** never trust `x-tenant-id` / `x-workspace-id`
 *   headers, query, or body; verify `getMembership(workspaceId, userId)` (`@molecule/api-resource-workspace`,
 *   `403`/`404` on null) before `runWithTenant()`, or set `resolveAuthorizedTenantIds`.
 * - **No DB schemas or automatic query scoping:** filter every tenant read, update, and delete
 *   (including by-id lookups to prevent IDOR) by `getTenant()`, and stamp `workspace_id` /
 *   `tenant_id` from `getTenant()` on writes.
 * - **Request-scoped context (`AsyncLocalStorage`):** `getTenant()` isolates concurrent requests
 *   across `await`s; `setTenant()` throws outside a scope. Use `runWithTenant(workspaceId, fn)`
 *   for jobs and custom middleware.
 * - **In-memory registry only:** `createTenant()`/`listTenants()` live in a per-process `Map`
 *   that resets on restart; persist workspaces in the database (`@molecule/api-resource-workspace`).
 *
 * ### Security & Wiring Notes
 *
 * 1. **Tenant context is request-scoped (`AsyncLocalStorage`), not a module
 *    global.** `getTenant()` always returns the current request's tenant, even
 *    across `await`s under concurrency, with no cross-request tenant bleed.
 *    `setTenant()` throws outside a request scope; use `runWithTenant()` for
 *    background jobs and custom workspace-membership middleware.
 * 2. **The tenant header is attacker-controlled (secure by default, [M5-2]).**
 *    Any caller can send `x-tenant-id: <victim-tenant>`. Without a
 *    `resolveAuthorizedTenantIds` resolver the middleware REFUSES (403) to honor
 *    the header at all, so the default never grants cross-tenant access. To
 *    authorize the header, pass `resolveAuthorizedTenantIds` (rejects 403 when the
 *    header tenant is not one the authenticated principal is a member of); or, if
 *    you gate membership upstream (for example via `getMembership(workspaceId, userId)`
 *    from `@molecule/api-resource-workspace`), enter the scope with
 *    `runWithTenant(workspaceId, () => next())`, or set
 *    `allowUnauthorizedTenantHeader: true` strictly behind that gate.
 *    Either way the middleware also validates the header tenant exists and is
 *    `active` (404/403 otherwise) before activating it.
 * 3. **Tenant records are IN-MEMORY and this provider does no database
 *    work.** `createTenant()` writes to a per-process `Map`, so tenants are
 *    lost on restart (the middleware then 404s every header tenant until
 *    they are re-created) and are NOT shared across instances. No database
 *    schema is created or selected, and queries are NOT scoped for you:
 *    enforcing per-tenant DATA isolation is the application's job. Read
 *    `getTenant()` in your data layer and filter every query by it (e.g. a
 *    `workspace_id` or `tenant_id` column). The package name refers to the
 *    intended schema-per-tenant strategy; the actual schema DDL / `search_path`
 *    scoping is not implemented here (there is no `schemaPrefix` option), so
 *    treat this bond as a tenant-context tracker, not a data-isolation boundary.
 *
 * @e2e
 * Integration checklist: this bond provides the tenant *context* + a secure
 * header middleware; it does NOT isolate data, so the app must scope its own
 * queries. Drive the real UI (live preview, no mocks) and check every box:
 * - [ ] Secure header handling: with `resolveAuthorizedTenantIds` or
 *   `getMembership(workspaceId, userId)` wired, a request carrying a spoofed
 *   tenant/workspace header for a tenant the authenticated caller is NOT a member
 *   of is rejected (403/404) and never activates that tenant; the same call with
 *   the caller's own tenant succeeds.
 * - [ ] Request-scoped context: inside a request `getTenant()` returns that
 *   request's tenant across `await`s, and two concurrent requests never see
 *   each other's tenant (no bleed).
 * - [ ] App-enforced data isolation (THIS bond does not do it for you): every
 *   read/write path filters by `getTenant()` (e.g. a `workspace_id` column).
 *   Create records as tenant A, then as tenant B confirm none of A's data is
 *   visible or reachable anywhere B can look (lists, detail, search, exports),
 *   and vice-versa. A box you can't check is an isolation bug in YOUR data
 *   layer to fix, never a skip.
 * - [ ] No IDOR across the boundary: as tenant B, hitting a record id that
 *   belongs to A returns 403/404, never A's data. Your handlers re-check
 *   tenant membership server-side on every access, not just at list time.
 * - [ ] Registry lifecycle: `createTenant`/`listTenants`/`deleteTenant` reflect
 *   the in-process registry; tenants are per-process and lost on restart, so
 *   back them with a persistent store before relying on them in production.
 *
 * @module
 * @example
 * ```typescript
 * import { findMany } from '@molecule/api-database'
 * import { getTenant, setProvider } from '@molecule/api-multi-tenancy'
 * import { provider, runWithTenant } from '@molecule/api-multi-tenancy-schema'
 * import { getMembership } from '@molecule/api-resource-workspace'
 *
 * setProvider(provider)
 *
 * // Verify DB membership before entering tenant context (never trust raw headers)
 * const membership = await getMembership(workspaceId, userId)
 * if (!membership) return res.status(404).json({ error: 'Workspace not found' })
 *
 * runWithTenant(workspaceId, async () => {
 *   // Scope EVERY query by getTenant(), including lookups by record id
 *   const rows = await findMany('projects', {
 *     where: [{ field: 'workspace_id', operator: '=', value: getTenant() }],
 *   })
 *   res.json(rows)
 * })
 * ```
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
