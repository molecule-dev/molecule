/**
 * Trigger.dev workflow provider for molecule.dev.
 *
 * Keeps workflow definitions, instances and history in a DURABLE STORE (any
 * `WorkflowProvider`, typically `@molecule/api-workflow-database`, whose
 * tables must be migrated) and, after the store commits each
 * `startInstance()` / `transition()`, triggers a Trigger.dev task with the
 * committed change as its payload — by default the task with id
 * `molecule-workflow`, or the task(s) a `task` router picks per event. Bond it
 * with `setProvider(createProvider({ store }))`; Trigger.dev itself never holds
 * workflow state. Also exposes `triggerTask`, `batchTriggerTasks`,
 * `triggerTasks`, `getRun` and `cancelRun` over Trigger.dev's REST API with
 * the global `fetch` — no Trigger.dev SDK required in the API.
 *
 * @example
 * ```typescript
 * import { createWorkflow, setProvider, startInstance } from '@molecule/api-workflow'
 * import { provider as databaseWorkflow } from '@molecule/api-workflow-database'
 * import { createProvider } from '@molecule/api-workflow-trigger-dev'
 *
 * const workflows = createProvider({
 *   store: databaseWorkflow,
 *   task: (event) =>
 *     event.type === 'instance.transitioned' && event.toState === 'shipped' ? 'ship-order' : null,
 * })
 * setProvider(workflows)
 *
 * const wf = await createWorkflow({
 *   name: 'order-lifecycle',
 *   initialState: 'paid',
 *   states: { paid: { transitions: { ship: { target: 'shipped' } } }, shipped: { final: true, transitions: {} } },
 * })
 * const instance = await startInstance(wf.id, { orderId: '123' })
 * const { runs } = await workflows.transitionWithDispatch(instance.id, 'ship')
 * console.log(runs)
 * ```
 *
 * @example
 * ```typescript
 * // Polling, cancelling Trigger.dev runs, and defining the remote task handler:
 * import { createWorkflow, setProvider, startInstance } from '@molecule/api-workflow'
 * import { provider as databaseWorkflow } from '@molecule/api-workflow-database'
 * import { cancelRun, createProvider, getRun } from '@molecule/api-workflow-trigger-dev'
 *
 * // State lives in the database bond. Entering `shipped` triggers the
 * // `ship-order` task; every other start or transition triggers nothing.
 * const workflows = createProvider({
 *   store: databaseWorkflow,
 *   task: (event) =>
 *     event.type === 'instance.transitioned' && event.toState === 'shipped' ? 'ship-order' : null,
 * })
 * setProvider(workflows)
 *
 * const workflow = await createWorkflow({
 *   name: 'order-lifecycle',
 *   initialState: 'paid',
 *   states: {
 *     paid: { transitions: { ship: { target: 'shipped' } } },
 *     shipped: { final: true, transitions: {} },
 *   },
 * })
 * const instance = await startInstance(workflow.id, { orderId: '123' })
 *
 * // transitionWithDispatch() also returns the Trigger.dev runs it started;
 * // store their ids with the order to follow them.
 * const { runs } = await workflows.transitionWithDispatch(instance.id, 'ship')
 *
 * // Later, e.g. when the customer withdraws the order before shipping finishes:
 * for (const { runId } of runs) {
 *   const run = await getRun(runId)
 *   console.log(run?.status) // 'QUEUED' | 'EXECUTING' | 'COMPLETED' | …
 *   if (run && !run.isFinished) await cancelRun(runId)
 * }
 *
 * // In the Trigger.dev project (trigger/ship-order.ts), the task receives the event:
 * //   export const shipOrder = task({
 * //     id: 'ship-order',
 * //     run: async (event: { instanceId: string; toState: string; data: Record<string, unknown> }) => { … },
 * //   })
 * ```
 *
 * @remarks
 * - **Trigger.dev is NOT the state store.** It keeps runs only for the plan's
 *   retention window, so pass a durable store: `createProvider({ store })`, or
 *   `setWorkflowStore(store)` before bonding the exported `provider` (which
 *   throws a message naming this fix until a store is set). A Trigger.dev
 *   workflow provider cannot be its own store.
 * - **Commit first, then trigger.** `TRIGGER_SECRET_KEY` is checked BEFORE the
 *   write (503 `config.notConfigured` when missing, even if the router would
 *   trigger nothing). If triggering fails after the write, the call throws
 *   `TriggerDevWorkflowDispatchError` carrying the committed `instance` and the
 *   unsent `requests` (also logged): do NOT repeat the transition — it already
 *   happened — re-send with `triggerTasks(error.requests)`; each request keeps
 *   its idempotency key, so a task never runs twice.
 * - **The default task id is `molecule-workflow`.** Define
 *   `task({ id: 'molecule-workflow', run })` in your Trigger.dev project and
 *   deploy it (or run `trigger dev`), or pass `task: 'your-task-id'` / a
 *   router. Triggering a task id that is not deployed in the key's environment
 *   fails with a 404 `TriggerDevApiError`. A router returning several routes
 *   sends them as ONE batch request (`batchTriggerTasks`).
 * - **Payloads**: `{ type: 'instance.started', instanceId, workflowId, state,
 *   data }` or `{ type: 'instance.transitioned', instanceId, workflowId,
 *   action, fromState, toState, final, input, data }`. Tasks run later, so read
 *   the payload instead of assuming the instance is still in that state. Runs
 *   are tagged `workflow:<workflowId>` and `instance:<instanceId>` for
 *   dashboard filtering. Payloads are stored and shown in the Trigger.dev
 *   dashboard: keep secrets out of instance data.
 * - **Guards and hooks still run in the store.** With the database store,
 *   `registerGuard` / `registerAction` / `registerHook` handlers run inside
 *   `transition()` before anything is triggered; put slow or retryable work in
 *   Trigger.dev tasks instead.
 * - **Requests retry**: network failures, timeouts (30 s), 408, 409, 429 and
 *   5xx get up to 3 attempts (honoring `Retry-After`). Every trigger carries an
 *   idempotency key (a random one unless you pass `idempotencyKey`), so a
 *   retry never starts a second run. Trigger.dev honors keys for 30 days.
 * - `getRun()` resolves `null` for an unknown or retention-expired run; a 404
 *   that is not Trigger.dev's JSON error (a wrong `TRIGGER_API_URL`) throws.
 *   `cancelRun()` on a finished run is accepted and does nothing. With a
 *   public (non-secret) key Trigger.dev omits `payload` and `output`.
 * - **Self-hosting:** set `TRIGGER_API_URL` to the instance ORIGIN
 *   (`https://trigger.example.com`, no `/api/v1`), the same value the
 *   Trigger.dev CLI and SDK read. Variables are read on each call, never at
 *   import time.
 * - Vendor failures throw `TriggerDevApiError` (`status`, `code`, `body`) or
 *   `TriggerDevNetworkError`, reported with `trackBondFailure` and
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware answers 500 instead of echoing Trigger.dev's status.
 * - Like the store, nothing is user-scoped and transitions are
 *   read-then-write: authorize server-side and serialize concurrent
 *   transitions per instance yourself.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './config.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
