/**
 * Trigger.dev workflow provider types.
 *
 * Request and response shapes for the Trigger.dev v3 management REST API
 * (trigger, batch trigger, retrieve run, cancel run) normalized to camelCase,
 * the payloads this bond sends to Trigger.dev tasks, and the provider's
 * options and extended interface.
 *
 * @module
 */

import type { WorkflowInstance, WorkflowProvider } from '@molecule/api-workflow'

/**
 * Status of a Trigger.dev run. `'UNKNOWN'` stands for a status this bond does
 * not know yet; the run's {@link TriggerDevRun.rawStatus} still carries the
 * exact value Trigger.dev returned.
 */
export type TriggerDevRunStatus =
  | 'PENDING_VERSION'
  | 'DELAYED'
  | 'QUEUED'
  | 'DEQUEUED'
  | 'EXECUTING'
  | 'WAITING'
  | 'REATTEMPTING'
  | 'FROZEN'
  | 'COMPLETED'
  | 'CANCELED'
  | 'FAILED'
  | 'CRASHED'
  | 'INTERRUPTED'
  | 'SYSTEM_FAILURE'
  | 'EXPIRED'
  | 'TIMED_OUT'
  | 'UNKNOWN'

/**
 * A Trigger.dev machine preset, overriding the task's own machine for one run.
 */
export type TriggerDevMachinePreset =
  'micro' | 'small-1x' | 'small-2x' | 'medium-1x' | 'medium-2x' | 'large-1x' | 'large-2x'

/**
 * Options for one triggered run (the `options` object of Trigger.dev's trigger request).
 */
export interface TriggerDevTriggerOptions {
  /** Name of a queue defined in your Trigger.dev project (sent as `queue: { name }`). */
  queue?: string
  /** Scopes the queue's concurrency limit to this key (e.g. one run at a time per user). */
  concurrencyKey?: string
  /**
   * Prevents duplicate runs: triggering again with the same key returns the
   * existing run instead of starting a new one. Trigger.dev honors a key for
   * 30 days by default.
   */
  idempotencyKey?: string
  /** Time-to-live: a run not started within it (`'1h42m'`, or seconds) expires and never runs. */
  ttl?: string | number
  /** Delay before the run is enqueued (`'15m'`, `'2w'`, an ISO date string, or a `Date`). */
  delay?: string | Date
  /** Run tags for filtering in the dashboard (at most 10, each under 128 characters). */
  tags?: string[]
  /** Machine preset for this run. */
  machine?: TriggerDevMachinePreset
}

/**
 * One task to trigger: its identifier, payload and run options.
 */
export interface TriggerDevTaskRequest {
  /** The task identifier — the `id` passed to `task({ id })` in your Trigger.dev project. */
  taskId: string
  /** The JSON payload the task's `run` function receives. */
  payload?: unknown
  /** Optional JSON context stored with the run. */
  context?: unknown
  /** Options for this run. */
  options?: TriggerDevTriggerOptions
}

/**
 * A run Trigger.dev created (or returned for an idempotency key it already knew).
 */
export interface TriggerDevTriggeredRun {
  /** The run ID (`run_…`) — pass it to `getRun()` or `cancelRun()`. */
  runId: string
  /** The task identifier the run belongs to. */
  taskId: string
}

/**
 * Result of triggering several tasks in one batch request.
 */
export interface TriggerDevBatchResult {
  /** The batch ID (`batch_…`). */
  batchId: string
  /** One run per requested item, in request order. */
  runs: TriggerDevTriggeredRun[]
}

/**
 * Result of {@link TriggerDevTaskRequest}s sent through `triggerTasks()`.
 */
export interface TriggerDevTriggerTasksResult {
  /** The batch ID when two or more tasks went out as one batch, otherwise `null`. */
  batchId: string | null
  /** One run per request, in request order (empty when nothing was sent). */
  runs: TriggerDevTriggeredRun[]
}

/**
 * Result of a cancel request. Cancelling a run that already finished has no effect.
 */
export interface TriggerDevCancelResult {
  /** The ID of the run the cancel request was accepted for. */
  runId: string
}

/**
 * The error a failed run reported.
 */
export interface TriggerDevRunError {
  /** The error message. */
  message: string
  /** The error name, when Trigger.dev recorded one. */
  name?: string
  /** The stack trace, when Trigger.dev recorded one. */
  stackTrace?: string
}

/**
 * A run as returned by Trigger.dev's retrieve-run endpoint, normalized.
 */
export interface TriggerDevRun {
  /** The run ID (`run_…`). */
  id: string
  /** The run status (`'UNKNOWN'` for a status this bond does not know). */
  status: TriggerDevRunStatus
  /** The status string exactly as Trigger.dev returned it. */
  rawStatus: string
  /** Whether the run has reached a final status and will not change again. */
  isFinished: boolean
  /** The task identifier the run belongs to. */
  taskIdentifier: string
  /** When the run was created (ISO 8601). */
  createdAt: string
  /** When the run last changed (ISO 8601). */
  updatedAt: string
  /** When the run started executing (ISO 8601), if it has. */
  startedAt?: string
  /** When the run finished (ISO 8601), if it has. */
  finishedAt?: string
  /** When a delayed run will be enqueued (ISO 8601), if it was triggered with a delay. */
  delayedUntil?: string
  /** When the run expired because its TTL passed (ISO 8601), if it did. */
  expiredAt?: string
  /** The idempotency key the run was triggered with, if any. */
  idempotencyKey?: string
  /** The worker version that ran (or will run) the task. */
  version?: string
  /** Whether the run was started from the dashboard's test page. */
  isTest: boolean
  /** The run's tags. */
  tags: string[]
  /** The run's metadata object, if it has one. */
  metadata?: Record<string, unknown>
  /** The payload the task received (omitted when it is too large; see `payloadPresignedUrl`). */
  payload?: unknown
  /** A short-lived URL to download a payload too large to inline. */
  payloadPresignedUrl?: string
  /** The task's return value, once it has one (see `outputPresignedUrl` for large outputs). */
  output?: unknown
  /** A short-lived URL to download an output too large to inline. */
  outputPresignedUrl?: string
  /** The error, when the run failed. */
  error?: TriggerDevRunError
  /** How many attempts the run has made. */
  attemptCount: number
  /** The batch the run belongs to, if it was batch-triggered. */
  batchId?: string
  /** Compute cost so far in cents (not charged for DEV runs). */
  costInCents?: number
  /** Compute duration so far in milliseconds (waits excluded). */
  durationMs?: number
}

/**
 * The error body Trigger.dev returns on a non-2xx response.
 */
export interface TriggerDevErrorBody {
  /** Human-readable error description, e.g. `"Run not found"`. */
  error?: string
  /** Machine-readable error code, when the response carried one. */
  code?: string
}

/**
 * The Trigger.dev API operations this bond performs (the `operation` reported
 * with `trackBondFailure`).
 */
export type TriggerDevOperation = 'triggerTask' | 'batchTriggerTasks' | 'getRun' | 'cancelRun'

/**
 * Payload sent to Trigger.dev tasks after `startInstance()` commits a new instance.
 */
export interface TriggerDevWorkflowStartedEvent {
  /** Discriminator. */
  type: 'instance.started'
  /** The new instance's ID (from the durable store). */
  instanceId: string
  /** The workflow definition the instance belongs to. */
  workflowId: string
  /** The instance's initial state. */
  state: string
  /** The instance's initial data. */
  data: Record<string, unknown>
}

/**
 * Payload sent to Trigger.dev tasks after `transition()` commits a transition.
 */
export interface TriggerDevWorkflowTransitionedEvent {
  /** Discriminator. */
  type: 'instance.transitioned'
  /** The transitioned instance's ID. */
  instanceId: string
  /** The workflow definition the instance belongs to. */
  workflowId: string
  /** The action that triggered the transition. */
  action: string
  /** The state the instance left. */
  fromState: string
  /** The state the instance entered. */
  toState: string
  /** Whether `toState` is marked `final` in the workflow definition. */
  final: boolean
  /** The `data` passed to this `transition()` call (`{}` when none). */
  input: Record<string, unknown>
  /** The instance's full data after the transition, as the store persisted it. */
  data: Record<string, unknown>
}

/**
 * A committed workflow change, sent as the payload of each triggered task.
 */
export type TriggerDevWorkflowEvent =
  TriggerDevWorkflowStartedEvent | TriggerDevWorkflowTransitionedEvent

/**
 * One task a workflow event should trigger, with optional run options.
 */
export interface TriggerDevTaskTarget {
  /** The task identifier to trigger. */
  taskId: string
  /** Run options; the bond adds an idempotency key and instance tags unless you set them. */
  options?: TriggerDevTriggerOptions
}

/**
 * A task identifier, or a task with run options.
 */
export type TriggerDevTaskRoute = string | TriggerDevTaskTarget

/**
 * Chooses the task(s) a committed workflow event triggers. Return one route,
 * several (sent as one batch request), or `null` / `undefined` / `[]` to
 * trigger nothing for this event.
 *
 * @param event - The committed start or transition.
 * @returns The task route(s) to trigger, or nothing.
 */
export type TriggerDevTaskRouter = (
  event: TriggerDevWorkflowEvent,
) => TriggerDevTaskRoute | readonly TriggerDevTaskRoute[] | null | undefined

/**
 * Options for `createProvider()`.
 */
export interface TriggerDevWorkflowOptions {
  /**
   * The DURABLE provider that owns workflow definitions, instances and history
   * — e.g. `provider` from `@molecule/api-workflow-database`. Trigger.dev keeps
   * runs only for its plan's retention window, so workflow state never lives
   * in Trigger.dev.
   */
  store: WorkflowProvider
  /**
   * The task every committed start and transition triggers (default
   * `'molecule-workflow'`), or a {@link TriggerDevTaskRouter} choosing the
   * task(s) per event.
   */
  task?: string | TriggerDevTaskRouter
}

/**
 * The outcome of a start or transition that was committed to the store and dispatched to Trigger.dev.
 */
export interface TriggerDevDispatchResult {
  /** The instance as the store committed it. */
  instance: WorkflowInstance
  /** The event sent as each task's payload. */
  event: TriggerDevWorkflowEvent
  /** The requests that were sent (each carries its idempotency key); empty when the router chose none. */
  requests: TriggerDevTaskRequest[]
  /** The runs Trigger.dev created, in request order — pass a `runId` to `getRun()` or `cancelRun()`. */
  runs: TriggerDevTriggeredRun[]
  /** The batch ID when two or more tasks were triggered, otherwise `null`. */
  batchId: string | null
}

/**
 * A {@link WorkflowProvider} that also exposes the Trigger.dev runs each start
 * and transition triggered.
 */
export interface TriggerDevWorkflowProvider extends WorkflowProvider {
  /** Always `'trigger-dev'`. */
  readonly name: 'trigger-dev'

  /**
   * Starts an instance in the store, then triggers the routed Trigger.dev task(s).
   *
   * @param workflowId - The workflow to instantiate.
   * @param data - Optional initial instance data.
   * @returns The committed instance, the event, and the triggered runs.
   */
  startInstanceWithDispatch(
    workflowId: string,
    data?: Record<string, unknown>,
  ): Promise<TriggerDevDispatchResult>

  /**
   * Transitions an instance in the store, then triggers the routed Trigger.dev task(s).
   *
   * @param instanceId - The instance to transition.
   * @param action - The action name triggering the transition.
   * @param data - Optional data to merge into the instance.
   * @returns The committed instance, the event, and the triggered runs.
   */
  transitionWithDispatch(
    instanceId: string,
    action: string,
    data?: Record<string, unknown>,
  ): Promise<TriggerDevDispatchResult>
}
