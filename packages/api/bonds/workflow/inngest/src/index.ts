/**
 * Inngest workflow provider for molecule.dev.
 *
 * Keeps workflow definitions, instances and history in a durable store (any
 * `WorkflowProvider`, typically `@molecule/api-workflow-database`) and
 * publishes every committed instance start and transition to Inngest as an
 * event, so durable Inngest functions run the side effects. Also looks up the
 * function runs an event triggered and verifies `X-Inngest-Signature` on
 * requests from Inngest. Talks to Inngest's Event API and REST API with the
 * global `fetch` — no Inngest SDK required.
 *
 * @example
 * ```typescript
 * import { setProvider, startInstance } from '@molecule/api-workflow'
 * import { provider as databaseWorkflow } from '@molecule/api-workflow-database'
 * import {
 *   createProvider,
 *   getWorkflowEventNames,
 *   listInngestEventRuns,
 * } from '@molecule/api-workflow-inngest'
 *
 * // State lives in the database bond; each committed start and transition is
 * // also published to Inngest.
 * const workflows = createProvider({ store: databaseWorkflow })
 * setProvider(workflows)
 *
 * const instance = await startInstance('wf-order-lifecycle', { orderId: '123' })
 *
 * // Follow the Inngest function runs a transition triggered:
 * const { eventIds } = await workflows.transitionWithDispatch(instance.id, 'confirm')
 * const runs = await listInngestEventRuns(eventIds[0])
 * console.log(runs.map((run) => `${run.functionId}: ${run.status}`))
 *
 * // Trigger Inngest functions on these names, e.g.
 * // { event: names.transitioned, if: "event.data.toState == 'confirmed'" }.
 * const names = getWorkflowEventNames()
 * console.log(names.started, names.transitioned)
 * ```
 *
 * @remarks
 * - **Inngest is NOT the state store.** Inngest keeps events only for its
 *   plan's history retention (24 hours on Free, 7 days on Pro, 14 days on
 *   Business, up to 90 days on Enterprise), so this provider needs a durable
 *   store: `createProvider({ store })`, or `setWorkflowStore(store)` before
 *   bonding the exported `provider` (which throws a message naming this fix
 *   until a store is set). An Inngest provider cannot be its own store.
 * - **Commit first, then publish.** `startInstance()` / `transition()` write to
 *   the store, then send `molecule/workflow.instance.started` /
 *   `molecule/workflow.instance.transitioned` (prefix configurable with
 *   `eventPrefix`). `INNGEST_EVENT_KEY` is checked BEFORE the write, so a
 *   missing key never leaves an unpublished change (503
 *   `config.notConfigured`). If the publish itself fails after the write, the
 *   call throws `InngestWorkflowDispatchError` carrying the committed
 *   `instance` and the unsent `event` (also logged and reported with
 *   `trackBondFailure`): do not retry the transition — it already happened —
 *   re-send `error.event` with `sendInngestEvents()`; its `id` keeps Inngest
 *   from running the functions twice.
 * - **Guards and hooks still run in the store.** With the database store,
 *   `registerGuard` / `registerAction` / `registerHook` handlers run inside
 *   `transition()` before anything is published. Put slow or retryable side
 *   effects in Inngest functions triggered by the transitioned event instead;
 *   its `data` has `instanceId`, `workflowId`, `action`, `fromState`,
 *   `toState`, `final`, `input` (this call's data) and `data` (the full
 *   instance data). Inngest functions run later, so read `event.data` rather
 *   than assuming the instance is still in that state.
 * - **Event payloads are visible in the Inngest dashboard and size-limited.**
 *   Keep secrets out of instance data, and keep each event under the plan's
 *   maximum event size (256 KiB on Free, 3 MiB on paid plans) or Inngest
 *   rejects the publish (`InngestWorkflowDispatchError` wrapping an
 *   `InngestApiError`).
 * - Every published event gets a fresh random `id`, so a store that reuses
 *   instance ids (sequential keys, a reset dev database) never hits Inngest's
 *   24-hour `id` dedupe and silently starts no run.
 * - **REST lookups** (`getInngestEvent`, `listInngestEventRuns`,
 *   `getInngestRun`) authenticate with `INNGEST_SIGNING_KEY` as a Bearer token
 *   and retry a 401 once with `INNGEST_SIGNING_KEY_FALLBACK` (key rotation).
 *   An unknown or expired id resolves to `null` / `[]`; a 404 that is not
 *   Inngest's JSON error (a wrong `INNGEST_API_BASE_URL`) throws instead.
 * - **`verifyInngestSignature(rawBody, header)`** needs the RAW body (string
 *   or Buffer, e.g. `express.raw()`), never the parsed JSON. It refuses stale
 *   and future timestamps beyond 5 minutes, compares in constant time, tries
 *   the fallback key during a rotation, and throws `InngestSignatureError`
 *   tagged 401 (`workflow.error.invalidSignature`). The local Dev Server does
 *   not sign requests, so verification fails against it by design.
 * - **Local development / self-hosting:** set `INNGEST_EVENT_BASE_URL` and
 *   `INNGEST_API_BASE_URL` to `http://localhost:8288` (any event key works on
 *   the Dev Server). Set `INNGEST_ENV` when the keys belong to a branch
 *   environment; it is sent as `x-inngest-env`. Every variable is read on each
 *   call, never at import time.
 * - Vendor failures throw `InngestApiError` (`status`, `code`, `body`),
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware answers 500 instead of echoing Inngest's status.
 * - Like the store, nothing is user-scoped and transitions are
 *   read-then-write: authorize server-side and serialize concurrent
 *   transitions per instance yourself.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signature.js'
export * from './types.js'
