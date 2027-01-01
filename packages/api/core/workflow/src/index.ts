/**
 * Workflow/state machine core interface for molecule.dev.
 *
 * Defines the `WorkflowProvider` interface for managing workflow definitions,
 * instances, state transitions, and event history. Bond packages (database,
 * in-memory, etc.) implement this interface. Application code uses the
 * convenience functions which delegate to the bonded provider.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Declarative guards/hooks & schema:** `guard`/`action`/`onEnter`/`onExit` are keys (never `eval`'d). Register with `registerGuard`/`registerAction`/`registerHook` and apply `__setup__/workflow.sql` before use.
 * - **Transition legality & ownership:** `transition()` throws on illegal actions (drive controls from `getAvailableActions()`); persist ownership, authorize reads/transitions, and serialize per instance.
 * - **Safe HTTP execution boundary:** with `@molecule/api-ai-workflow-engine`, wrap user-supplied URLs in an `action` using `safeFetch()` + `AbortSignal.timeout()`; keep native `http` steps for trusted URLs only.
 * - **Durable state transitions:** separate `engine.execute()` side effects from durable commits: `startInstance()` -> `transition(id, 'start')` -> `execute()` -> `transition(id, 'succeed' | 'skip' | 'fail')`.
 * - **Failed-commit recovery:** memoize definition lookups (`listWorkflows()`/`createWorkflow()`) without caching rejections, cap context, and retry failed terminal commits without re-running external actions.
 * - **Stale-run reconciliation:** reconcile instances stuck in `queued`/`running` past a timeout via `transition(id, 'fail')`, falling back to `getInstance(id)` when a worker completes concurrently.
 *
 * @example
 * ```typescript
 * import { setProvider, createWorkflow, startInstance, transition } from '@molecule/api-workflow'
 * import { provider as dbWorkflow } from '@molecule/api-workflow-database'
 *
 * setProvider(dbWorkflow)
 *
 * const workflow = await createWorkflow({
 *   name: 'order-lifecycle',
 *   initialState: 'pending',
 *   states: {
 *     pending: { transitions: { confirm: { target: 'confirmed' } } },
 *     confirmed: { transitions: { ship: { target: 'shipped' } }, final: false },
 *     shipped: { transitions: { deliver: { target: 'delivered' } } },
 *     delivered: { final: true, transitions: {} },
 *   },
 * })
 *
 * const instance = await startInstance(workflow.id, { orderId: '123' })
 * await transition(instance.id, 'confirm')
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual workflow screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] Starting an instance lands in `initialState`; each UI action runs one `transition()`
 *   matching `getState()` and ordered `getHistory()` hops.
 * - [ ] Preconditions gate advancement (`getAvailableActions()` exposes only legal moves);
 *   branching routes to the expected target state.
 * - [ ] Failed steps transition to the defined retry/error/compensation state without
 *   wedging the instance; illegal actions throw and return 4xx.
 * - [ ] State survives page reload and server restart (`__setup__/workflow.sql` applied),
 *   and server-side ownership checks block cross-user reads or transitions.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
