/**
 * Testing utilities for molecule.dev API packages.
 *
 * Provides:
 * - In-memory mock implementations for five core interfaces: database (`DatabasePool`),
 *   cache, queue, emails, and logger.
 * - Real-HTTP loopback integration harness (`createTestApp`, `TestApp`, `TestHttpClient`,
 *   `TestResponse`, `expectJsonResponse`) with an isolated per-client cookie jar and checked
 *   JSON response assertions (`res.expectJson(expectedStatus)` / `expectJsonResponse(res, expectedStatus)`).
 * - Generic async test helpers (`waitFor`, `createDeferred`, `expectThrows`, `createSpy`,
 *   `randomString`/`randomEmail`/`randomUUID`) and fixture factories (`createUserFixture`,
 *   `createDeviceFixture`, `createSessionFixture`, `createMany`).
 *
 * @example
 * ```typescript
 * import { setPool } from '@molecule/api-database'
 * import { setTransport } from '@molecule/api-emails'
 * import {
 *   createMockDatabase,
 *   createMockEmail,
 *   createUserFixture,
 * } from '@molecule/api-testing'
 *
 * const db = createMockDatabase()
 * const email = createMockEmail()
 * setPool(db)
 * setTransport(email)
 *
 * // Queue per-query results (FIFO, one per query), then a persistent fallback.
 * db.setQueryResultOnce({ rows: [createUserFixture()], rowCount: 1 })
 * db.setQueryResult({ rows: [], rowCount: 0 })
 * email.failNext(new Error('SMTP down')) // next sendMail() rejects once
 * ```
 *
 * @example
 * ```typescript
 * // Real-HTTP integration test with checked JSON response assertions (no `res.body?.id`):
 * import { createTestApp, expectJsonResponse } from '@molecule/api-testing'
 *
 * interface Invoice {
 *   id: string
 *   total: number
 * }
 *
 * const isInvoice = (value: unknown): value is Invoice =>
 *   typeof value === 'object' &&
 *   value !== null &&
 *   typeof (value as { id?: unknown }).id === 'string' &&
 *   typeof (value as { total?: unknown }).total === 'number'
 *
 * export async function verifyInvoices(appOrServer: Parameters<typeof createTestApp>[0]) {
 *   const app = await createTestApp(appOrServer)
 *   try {
 *     const createdRes = await app.post<Invoice>('/api/invoices', { total: 4200 })
 *     // Throws if status !== 201 or body is missing, non-JSON, malformed, or JSON null:
 *     const created = createdRes.expectJson(201)
 *
 *     // Standalone helper also supports an optional runtime type guard:
 *     const fetchedRes = await app.get(`/api/invoices/${encodeURIComponent(created.id)}`)
 *     const fetched = expectJsonResponse(fetchedRes, 200, isInvoice)
 *     return fetched.id
 *   } finally {
 *     await app.close()
 *   }
 * }
 * ```
 *
 * @remarks
 * - **Checked JSON assertions (`res.expectJson` / `expectJsonResponse`):** `TestResponse<T>.body`
 *   is `undefined` at runtime whenever a response is empty (e.g. HTTP 204), non-JSON (HTML/plain
 *   text), or invalid JSON, even though `body` is typed as `T` for backwards compatibility with
 *   existing callers. Call `const data = res.expectJson(201)` (or `expectJsonResponse(res, 201)`
 *   / `expectJsonResponse(res, 200, isType)`) to assert the exact HTTP status (or 2xx when
 *   omitted) and guarantee a defined, non-null JSON payload (`NonNullable<T>`) instead of writing
 *   vacuous optional-chain checks like `expect(res.body?.slug)`.
 * - Wire mocks through each core's OWN setter: `setPool` (`@molecule/api-database`),
 *   `setTransport` (`@molecule/api-emails`), `setProvider` (`@molecule/api-cache`,
 *   `@molecule/api-queue`), and `setLogger` (`@molecule/api-logger`). Mocks exist ONLY for those
 *   five cores; for any other core, mock its bond with your test runner (e.g. `vi.mock`).
 * - `createMockDatabase().setQueryResult(result)` is **persistent**: every subsequent `query()`
 *   call (pool, connection, or transaction) returns that same result until you call
 *   `setQueryResult` again or `reset()`. Despite the name's resemblance to vitest's
 *   `mockResolvedValueOnce`, it is NOT a one-shot queue. A handler test that issues multiple
 *   distinct queries and needs each to see a different result must use
 *   `setQueryResultOnce(result)` instead (queued once-results are consumed first, in FIFO order,
 *   one per query, before queries fall back to the persistent `setQueryResult` value or the empty
 *   `{ rows: [], rowCount: 0 }` default).
 * - The prebuilt `mockDatabase` / `mockCache` / `mockQueue` / `mockEmail` / `mockLogger`
 *   constants are shared module-level singletons: recorded queries, sent messages, and cache
 *   entries bleed between test files that import them. Call `reset()` in `beforeEach`, or prefer
 *   the `createMockX()` factories for per-file isolation.
 * - Name collisions: `waitFor` also exists as vitest's `vi.waitFor` and in `@testing-library`;
 *   `createSpy` overlaps `vi.fn`. Import from ONE source per file so the wrong signature is not
 *   picked up silently.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './fixtures/index.js'
export * from './helpers/index.js'
export * from './http/index.js'
export * from './mocks/index.js'
