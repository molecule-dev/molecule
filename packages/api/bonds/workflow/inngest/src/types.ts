/**
 * Inngest workflow provider types.
 *
 * Wire shapes for Inngest's Event API and REST API (v1), the normalized
 * event/run records this bond returns, the payloads of the workflow events it
 * publishes, and the provider's options and extended interface.
 *
 * @module
 */

import type { WorkflowInstance, WorkflowProvider } from '@molecule/api-workflow'

/**
 * One event as accepted by Inngest's Event API (`POST /e/:eventKey`).
 */
export interface InngestEventPayload {
  /** Event name, e.g. `molecule/workflow.instance.transitioned` (max 256 characters). */
  name: string
  /** Event data; Inngest functions read it as `event.data`. */
  data: Record<string, unknown>
  /**
   * Idempotency key. Inngest still STORES a repeat of the same `id` sent within
   * 24 hours, but starts no new function run for it — so re-sending an event
   * with its original `id` is safe.
   */
  id?: string
  /** Event timestamp in Unix milliseconds (defaults to the time Inngest receives it). */
  ts?: number
  /** Optional user context attached to the event. */
  user?: Record<string, unknown>
  /** Optional event schema version. */
  v?: string
}

/**
 * Result of a successful Event API send.
 */
export interface InngestSendResult {
  /** Inngest's internal event IDs (ULIDs), one per sent event, in send order. */
  ids: string[]
  /** The `status` the Event API reported in its response body. */
  status: number
}

/**
 * An event as returned by Inngest's REST API (`/v1/events/:internalID`), normalized to camelCase.
 */
export interface InngestEvent {
  /** Inngest's internal event ID (ULID) — what the send response returns and REST lookups take. */
  internalId: string
  /** The `id` (idempotency key) the sender set; Inngest fills one in when the sender did not. */
  id: string
  /** The event name. */
  name: string
  /** The event data. */
  data: Record<string, unknown>
  /** The event timestamp in Unix milliseconds. */
  ts: number
  /** When Inngest received the event (RFC 3339). */
  receivedAt: string
}

/**
 * Status of an Inngest function run. `'Unknown'` stands for a status the REST
 * API v1 schema did not document when this bond was released.
 */
export type InngestRunStatus = 'Running' | 'Completed' | 'Failed' | 'Cancelled' | 'Unknown'

/**
 * A function run as returned by Inngest's REST API (`/v1/runs/:runID`,
 * `/v1/events/:internalID/runs`), normalized to camelCase.
 */
export interface InngestRun {
  /** The run ID. */
  runId: string
  /** The ID of the function that ran. */
  functionId: string
  /** The run status. */
  status: InngestRunStatus
  /** When the run was scheduled (RFC 3339). */
  startedAt: string
  /** When the run ended (RFC 3339), or `null` while it is still `Running`. */
  endedAt: string | null
  /** The internal ID of the triggering event, or `null` for cron/invoked runs. */
  eventId: string | null
  /** The value the function returned (`undefined` until it has one). */
  output: unknown
}

/**
 * The error body shape Inngest's APIs return on a non-2xx response.
 */
export interface InngestErrorBody {
  /** Human-readable error description. */
  error?: string
  /** Machine-readable error code, when the API supplies one. */
  code?: string
  /** The HTTP status echoed in the body, when present. */
  status?: number
}

/**
 * `data` of the `<prefix>.instance.started` event published by `startInstance()`.
 */
export interface InngestWorkflowStartedData {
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
 * `data` of the `<prefix>.instance.transitioned` event published by `transition()`.
 */
export interface InngestWorkflowTransitionedData {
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
 * The event names this provider publishes for one event prefix.
 */
export interface InngestWorkflowEventNames {
  /** Published after an instance is started. */
  started: string
  /** Published after an instance transitions. */
  transitioned: string
}

/**
 * Options for {@link InngestWorkflowProvider} construction.
 */
export interface InngestWorkflowOptions {
  /**
   * The DURABLE provider that owns workflow definitions, instances and history
   * — e.g. `provider` from `@molecule/api-workflow-database`. Inngest only keeps
   * event history for its plan's retention window (24 hours to 90 days), so
   * workflow state never lives in Inngest.
   */
  store: WorkflowProvider
  /**
   * Prefix of the published event names. Defaults to `molecule/workflow`,
   * giving `molecule/workflow.instance.started` and
   * `molecule/workflow.instance.transitioned`.
   */
  eventPrefix?: string
}

/**
 * The outcome of a start or transition that was committed to the store AND published to Inngest.
 */
export interface InngestDispatchResult {
  /** The instance as the store committed it. */
  instance: WorkflowInstance
  /** The event that was published (its `id` is the idempotency key). */
  event: InngestEventPayload
  /** Inngest's internal event IDs — pass one to `listInngestEventRuns()` to follow the triggered runs. */
  eventIds: string[]
}

/**
 * A {@link WorkflowProvider} that also exposes the Inngest dispatch result of
 * starts and transitions, so callers can follow the function runs they triggered.
 */
export interface InngestWorkflowProvider extends WorkflowProvider {
  /** Always `'inngest'`. */
  readonly name: 'inngest'

  /**
   * Starts an instance in the store, then publishes `<prefix>.instance.started`.
   *
   * @param workflowId - The workflow to instantiate.
   * @param data - Optional initial instance data.
   * @returns The committed instance, the published event and Inngest's event IDs.
   */
  startInstanceWithDispatch(
    workflowId: string,
    data?: Record<string, unknown>,
  ): Promise<InngestDispatchResult>

  /**
   * Transitions an instance in the store, then publishes `<prefix>.instance.transitioned`.
   *
   * @param instanceId - The instance to transition.
   * @param action - The action name triggering the transition.
   * @param data - Optional data to merge into the instance.
   * @returns The committed instance, the published event and Inngest's event IDs.
   */
  transitionWithDispatch(
    instanceId: string,
    action: string,
    data?: Record<string, unknown>,
  ): Promise<InngestDispatchResult>
}

/**
 * Why an `X-Inngest-Signature` check failed.
 */
export type InngestSignatureFailureReason = 'missing' | 'malformed' | 'expired' | 'mismatch'

/**
 * Options for `verifyInngestSignature()`.
 */
export interface InngestSignatureVerifyOptions {
  /** The current time in Unix seconds (defaults to now). */
  nowSeconds?: number
  /** How far the signature timestamp may be from now, in seconds (defaults to 300). */
  toleranceSeconds?: number
}
