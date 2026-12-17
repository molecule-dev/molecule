/**
 * Inngest implementation of WorkflowProvider.
 *
 * Workflow state (definitions, instances, history) lives in a DURABLE store —
 * another `WorkflowProvider`, typically `@molecule/api-workflow-database` —
 * because Inngest only keeps events for its plan's history retention (24 hours
 * to 90 days). This provider delegates every read and write to that store and,
 * once a start or transition has COMMITTED, publishes it to Inngest so durable
 * Inngest functions run the side effects (`<prefix>.instance.started`,
 * `<prefix>.instance.transitioned`).
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions even when
// provider.js is imported directly (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import type {
  Workflow,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowProvider,
} from '@molecule/api-workflow'

import { sendInngestEvents } from './client.js'
import { requireEventKey } from './config.js'
import type {
  InngestDispatchResult,
  InngestEventPayload,
  InngestWorkflowEventNames,
  InngestWorkflowOptions,
  InngestWorkflowProvider,
  InngestWorkflowStartedData,
  InngestWorkflowTransitionedData,
} from './types.js'

/** Default prefix of the event names this provider publishes. */
export const INNGEST_WORKFLOW_DEFAULT_EVENT_PREFIX = 'molecule/workflow'

/** Inngest's documented maximum event name length. */
const MAX_EVENT_NAME_LENGTH = 256

/** The longest suffix appended to a prefix (`.instance.transitioned`). */
const LONGEST_EVENT_SUFFIX = '.instance.transitioned'

const logger = getLogger()

/**
 * Builds the event names for one prefix.
 *
 * @param eventPrefix - The prefix (defaults to {@link INNGEST_WORKFLOW_DEFAULT_EVENT_PREFIX}).
 * @returns The `started` and `transitioned` event names — use them as Inngest function triggers.
 * @throws {TypeError} When the prefix is empty, contains whitespace, or makes a name longer than 256 characters.
 */
export function getWorkflowEventNames(
  eventPrefix: string = INNGEST_WORKFLOW_DEFAULT_EVENT_PREFIX,
): InngestWorkflowEventNames {
  if (typeof eventPrefix !== 'string' || eventPrefix === '' || /\s/.test(eventPrefix)) {
    throw new TypeError('eventPrefix must be a non-empty string without whitespace')
  }
  if (eventPrefix.length + LONGEST_EVENT_SUFFIX.length > MAX_EVENT_NAME_LENGTH) {
    throw new TypeError(
      `eventPrefix is too long: Inngest event names are limited to ${MAX_EVENT_NAME_LENGTH} characters`,
    )
  }
  return {
    started: `${eventPrefix}.instance.started`,
    transitioned: `${eventPrefix}.instance.transitioned`,
  }
}

/**
 * Thrown when a start or transition COMMITTED to the store but publishing its
 * event to Inngest failed, so no Inngest function was triggered for it.
 *
 * The instance is already in its new state — retrying the transition would
 * fail. Re-send `error.event` with `sendInngestEvents()` instead: it keeps its
 * original `id`, so Inngest never runs its functions twice for it.
 */
export class InngestWorkflowDispatchError extends Error {
  /** The instance as the store committed it. */
  readonly instance: WorkflowInstance
  /** The event that was not published; re-send it unchanged. */
  readonly event: InngestEventPayload

  /**
   * Builds the error for one failed publish.
   *
   * @param instance - The instance as the store committed it.
   * @param event - The event that was not published.
   * @param cause - The publish failure.
   */
  constructor(instance: WorkflowInstance, event: InngestEventPayload, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(
      `Workflow instance '${instance.id}' was saved in state '${instance.state}', but publishing ` +
        `'${event.name}' to Inngest failed (${reason}). Re-send error.event with sendInngestEvents(); ` +
        'its id keeps the retry from running Inngest functions twice.',
      { cause },
    )
    this.name = 'InngestWorkflowDispatchError'
    this.instance = instance
    this.event = event
  }
}

/** Every provider this module built — none of them may be used as a store. */
const inngestProviders = new WeakSet<WorkflowProvider>()

/** The store used by the default {@link provider}, set with {@link setWorkflowStore}. */
let configuredStore: WorkflowProvider | undefined

const MISSING_STORE_MESSAGE =
  '@molecule/api-workflow-inngest has no durable store. Inngest keeps event history for only ' +
  '24 hours to 90 days, so workflow state cannot live there: call ' +
  'setWorkflowStore(provider from @molecule/api-workflow-database) at startup, or bond ' +
  'createProvider({ store }) instead of provider.'

/**
 * Checks that a value can serve as the durable store.
 *
 * @param store - The candidate store.
 * @throws {TypeError} When it is not a WorkflowProvider, or is itself an Inngest workflow provider.
 */
function assertStore(store: WorkflowProvider): void {
  const methods: (keyof WorkflowProvider)[] = [
    'createWorkflow',
    'getWorkflow',
    'listWorkflows',
    'startInstance',
    'getInstance',
    'transition',
    'getState',
    'getHistory',
    'getAvailableActions',
  ]
  if (
    typeof store !== 'object' ||
    store === null ||
    methods.some((method) => typeof store[method] !== 'function')
  ) {
    throw new TypeError(
      'The Inngest workflow store must be a WorkflowProvider, e.g. provider from @molecule/api-workflow-database',
    )
  }
  if (inngestProviders.has(store)) {
    throw new TypeError(
      'An Inngest workflow provider cannot be its own store: pass a durable WorkflowProvider, e.g. provider from @molecule/api-workflow-database',
    )
  }
}

/**
 * Sets the durable store used by the default {@link provider}. Call it once at
 * startup, before the first workflow call.
 *
 * @param store - A durable WorkflowProvider, e.g. `provider` from `@molecule/api-workflow-database`.
 * @throws {TypeError} When `store` is not a WorkflowProvider or is an Inngest workflow provider.
 */
export function setWorkflowStore(store: WorkflowProvider): void {
  assertStore(store)
  configuredStore = store
}

/**
 * Publishes one event for a committed instance.
 *
 * @param instance - The instance as the store committed it.
 * @param event - The event to publish.
 * @returns The dispatch result.
 * @throws {InngestWorkflowDispatchError} When publishing fails.
 */
async function dispatch(
  instance: WorkflowInstance,
  event: InngestEventPayload,
): Promise<InngestDispatchResult> {
  try {
    const { ids } = await sendInngestEvents(event)
    return { instance, event, eventIds: ids }
  } catch (error) {
    const dispatchError = new InngestWorkflowDispatchError(instance, event, error)
    // Logged as well as thrown: the state change is already committed, so a
    // caller that swallows the error must not hide an untriggered side effect.
    logger.error(dispatchError.message)
    throw dispatchError
  }
}

/**
 * Builds a provider around a store resolver.
 *
 * @param resolveStore - Returns the durable store for each call.
 * @param eventPrefix - The prefix of the published event names.
 * @returns The provider.
 */
function buildProvider(
  resolveStore: () => WorkflowProvider,
  eventPrefix?: string,
): InngestWorkflowProvider {
  const names = getWorkflowEventNames(eventPrefix)

  const built: InngestWorkflowProvider = {
    name: 'inngest',

    async createWorkflow(definition: WorkflowDefinition): Promise<Workflow> {
      return resolveStore().createWorkflow(definition)
    },

    async getWorkflow(workflowId: string): Promise<Workflow | null> {
      return resolveStore().getWorkflow(workflowId)
    },

    async listWorkflows(): Promise<Workflow[]> {
      return resolveStore().listWorkflows()
    },

    async startInstanceWithDispatch(
      workflowId: string,
      data?: Record<string, unknown>,
    ): Promise<InngestDispatchResult> {
      // Fail BEFORE committing: an instance must never start without its event.
      requireEventKey()
      const store = resolveStore()

      const instance = await store.startInstance(workflowId, data)
      const eventData: InngestWorkflowStartedData = {
        instanceId: instance.id,
        workflowId: instance.workflowId,
        state: instance.state,
        data: instance.data,
      }
      return dispatch(instance, {
        // A random part keeps ids unique even when the store reuses instance
        // ids (sequential keys, a reset dev database) within Inngest's 24 h
        // dedupe window — a reused id would silently start no function run.
        id: `${names.started}:${instance.id}:${randomUUID()}`,
        name: names.started,
        ts: Date.now(),
        data: { ...eventData },
      })
    },

    async startInstance(
      workflowId: string,
      data?: Record<string, unknown>,
    ): Promise<WorkflowInstance> {
      return (await built.startInstanceWithDispatch(workflowId, data)).instance
    },

    async getInstance(instanceId: string): Promise<WorkflowInstance | null> {
      return resolveStore().getInstance(instanceId)
    },

    async transitionWithDispatch(
      instanceId: string,
      action: string,
      data?: Record<string, unknown>,
    ): Promise<InngestDispatchResult> {
      // Fail BEFORE committing: a transition must never land without its event.
      requireEventKey()
      const store = resolveStore()

      // Read everything the event needs BEFORE the write, so nothing after
      // the commit can fail except the publish itself.
      const before = await store.getInstance(instanceId)
      if (!before) throw new Error(`Workflow instance '${instanceId}' not found`)
      const workflow = await store.getWorkflow(before.workflowId)

      const instance = await store.transition(instanceId, action, data)
      const eventData: InngestWorkflowTransitionedData = {
        instanceId: instance.id,
        workflowId: instance.workflowId,
        action,
        fromState: before.state,
        toState: instance.state,
        final: workflow?.states[instance.state]?.final === true,
        input: data ?? {},
        data: instance.data,
      }
      return dispatch(instance, {
        id: `${names.transitioned}:${instance.id}:${randomUUID()}`,
        name: names.transitioned,
        ts: Date.now(),
        data: { ...eventData },
      })
    },

    async transition(
      instanceId: string,
      action: string,
      data?: Record<string, unknown>,
    ): Promise<WorkflowInstance> {
      return (await built.transitionWithDispatch(instanceId, action, data)).instance
    },

    async getState(instanceId: string): Promise<string> {
      return resolveStore().getState(instanceId)
    },

    async getHistory(instanceId: string): Promise<WorkflowEvent[]> {
      return resolveStore().getHistory(instanceId)
    },

    async getAvailableActions(instanceId: string): Promise<string[]> {
      return resolveStore().getAvailableActions(instanceId)
    },
  }

  inngestProviders.add(built)
  return built
}

/**
 * Creates an Inngest workflow provider over an explicit durable store.
 *
 * @param options - The durable store and an optional event-name prefix.
 * @returns A provider to bond with `setProvider()` from `@molecule/api-workflow`.
 * @throws {TypeError} When `store` is not a durable WorkflowProvider or `eventPrefix` is invalid.
 */
export function createProvider(options: InngestWorkflowOptions): InngestWorkflowProvider {
  const store = options?.store
  assertStore(store)
  return buildProvider(() => store, options.eventPrefix)
}

/**
 * Inngest workflow provider implementing the {@link WorkflowProvider} interface
 * over the store set with {@link setWorkflowStore}. Every call throws a clear
 * error naming the fix until a store is set.
 */
export const provider: InngestWorkflowProvider = buildProvider(() => {
  if (!configuredStore) throw new Error(MISSING_STORE_MESSAGE)
  return configuredStore
})
