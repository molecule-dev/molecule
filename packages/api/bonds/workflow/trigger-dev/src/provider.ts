/**
 * Trigger.dev implementation of WorkflowProvider.
 *
 * Workflow definitions, instances and history live in a durable store (any
 * `WorkflowProvider`, typically `@molecule/api-workflow-database`). After the
 * store commits a start or transition, the routed Trigger.dev task(s) are
 * triggered with the committed change as their payload.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { getLogger } from '@molecule/api-bond'
import type {
  Workflow,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowProvider,
} from '@molecule/api-workflow'

import { triggerTasks } from './client.js'
import {
  requireTriggerSecretKey,
  TRIGGER_DEV_MAX_RUN_TAGS,
  TRIGGER_DEV_MAX_TAG_LENGTH,
} from './config.js'
import type {
  TriggerDevDispatchResult,
  TriggerDevTaskRequest,
  TriggerDevTaskRoute,
  TriggerDevTaskRouter,
  TriggerDevTaskTarget,
  TriggerDevWorkflowEvent,
  TriggerDevWorkflowOptions,
  TriggerDevWorkflowProvider,
  TriggerDevWorkflowStartedEvent,
  TriggerDevWorkflowTransitionedEvent,
} from './types.js'

/** The task triggered for every start and transition when no `task` option is given. */
export const TRIGGER_DEV_WORKFLOW_DEFAULT_TASK_ID = 'molecule-workflow'

/** What the secret key is needed for, named in the config-missing error. */
const DISPATCH_CAPABILITY = 'workflow task dispatch'

/**
 * Thrown by `startInstance()` / `transition()` when the store COMMITTED the
 * change but its Trigger.dev task(s) were not triggered.
 *
 * Do not repeat the start or transition — it already happened. When
 * `requests` is non-empty, re-send it with `triggerTasks(error.requests)`:
 * each request keeps its idempotency key, so Trigger.dev never runs a task
 * twice. When `requests` is empty, the task router threw (the `cause`) and
 * nothing was sent; fix the router.
 */
export class TriggerDevWorkflowDispatchError extends Error {
  /** The instance as the store committed it. */
  readonly instance: WorkflowInstance
  /** The event the task(s) were to receive as payload. */
  readonly event: TriggerDevWorkflowEvent
  /** The requests that were not confirmed; re-send them unchanged with `triggerTasks()`. */
  readonly requests: TriggerDevTaskRequest[]

  /**
   * Builds the error for one failed dispatch.
   *
   * @param instance - The instance as the store committed it.
   * @param event - The event the task(s) were to receive.
   * @param requests - The requests that were not confirmed (empty when the router threw).
   * @param cause - The failure.
   */
  constructor(
    instance: WorkflowInstance,
    event: TriggerDevWorkflowEvent,
    requests: TriggerDevTaskRequest[],
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const saved = `Workflow instance '${instance.id}' was saved in state '${instance.state}', but`
    super(
      requests.length === 0
        ? `${saved} choosing its Trigger.dev task failed (${reason}); nothing was sent. Fix the task router.`
        : `${saved} triggering ${requests.map((r) => `'${r.taskId}'`).join(', ')} on Trigger.dev ` +
            `failed (${reason}). Do not repeat the ${event.type === 'instance.started' ? 'start' : 'transition'}; ` +
            're-send error.requests with triggerTasks() — their idempotency keys keep a task from running twice.',
      { cause },
    )
    this.name = 'TriggerDevWorkflowDispatchError'
    this.instance = instance
    this.event = event
    this.requests = requests
  }
}

/** Every provider this module built — none of them may be used as a store. */
const triggerDevProviders = new WeakSet<object>()

/** The store used by the default {@link provider}, set with {@link setWorkflowStore}. */
let configuredStore: WorkflowProvider | undefined

const MISSING_STORE_MESSAGE =
  '@molecule/api-workflow-trigger-dev has no durable store. Trigger.dev keeps runs only for ' +
  "its plan's retention window, so workflow state cannot live there: call " +
  'setWorkflowStore(provider from @molecule/api-workflow-database) at startup, or bond ' +
  'createProvider({ store }) instead of provider.'

/** The WorkflowProvider methods a store must have. */
const STORE_METHODS: readonly (keyof WorkflowProvider)[] = [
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

/**
 * Checks that a value can serve as the durable store.
 *
 * @param store - The candidate store.
 * @throws {TypeError} When it is not a WorkflowProvider, or is itself a Trigger.dev workflow provider.
 */
function assertStore(store: unknown): asserts store is WorkflowProvider {
  if (
    typeof store !== 'object' ||
    store === null ||
    STORE_METHODS.some((method) => typeof Reflect.get(store, method) !== 'function')
  ) {
    throw new TypeError(
      'The Trigger.dev workflow store must be a WorkflowProvider, e.g. provider from @molecule/api-workflow-database',
    )
  }
  if (triggerDevProviders.has(store)) {
    throw new TypeError(
      'A Trigger.dev workflow provider cannot be its own store: pass a durable WorkflowProvider, e.g. provider from @molecule/api-workflow-database',
    )
  }
}

/**
 * Sets the durable store used by the default {@link provider}. Call it once at
 * startup, before the first workflow call.
 *
 * @param store - A durable WorkflowProvider, e.g. `provider` from `@molecule/api-workflow-database`.
 * @throws {TypeError} When `store` is not a WorkflowProvider or is a Trigger.dev workflow provider.
 */
export function setWorkflowStore(store: WorkflowProvider): void {
  assertStore(store)
  configuredStore = store
}

/**
 * Whether a router result is a list of routes.
 *
 * @param value - The router result.
 * @returns `true` for an array.
 */
function isRouteList(
  value: TriggerDevTaskRoute | readonly TriggerDevTaskRoute[],
): value is readonly TriggerDevTaskRoute[] {
  return Array.isArray(value)
}

/**
 * Resolves the task targets an event triggers.
 *
 * @param task - The `task` option: a task id or a router.
 * @param event - The committed event.
 * @returns The targets, possibly none.
 * @throws {TypeError} When the router returns something that is not a task route.
 */
function resolveTargets(
  task: string | TriggerDevTaskRouter,
  event: TriggerDevWorkflowEvent,
): TriggerDevTaskTarget[] {
  const chosen = typeof task === 'string' ? task : task(event)
  if (chosen === null || chosen === undefined) return []
  const routes = isRouteList(chosen) ? chosen : [chosen]
  return routes.map((route): TriggerDevTaskTarget => {
    const target: Partial<TriggerDevTaskTarget> =
      typeof route === 'string' ? { taskId: route } : route
    if (typeof target?.taskId !== 'string' || target.taskId.trim() === '') {
      throw new TypeError(
        'A Trigger.dev task route must be a non-empty task id or { taskId, options }',
      )
    }
    return { taskId: target.taskId, options: target.options }
  })
}

/**
 * Builds the trigger request for one target: the event as payload, a fresh
 * idempotency key (unless the target set one) and `workflow:` / `instance:`
 * tags while there is room under Trigger.dev's limits.
 *
 * @param target - The task target.
 * @param event - The committed event.
 * @returns The request.
 */
function toTaskRequest(
  target: TriggerDevTaskTarget,
  event: TriggerDevWorkflowEvent,
): TriggerDevTaskRequest {
  const tags = [...(target.options?.tags ?? [])]
  for (const tag of [`workflow:${event.workflowId}`, `instance:${event.instanceId}`]) {
    if (tags.length >= TRIGGER_DEV_MAX_RUN_TAGS) break
    if (tag.length <= TRIGGER_DEV_MAX_TAG_LENGTH && !tags.includes(tag)) tags.push(tag)
  }
  return {
    taskId: target.taskId,
    payload: event,
    options: {
      ...target.options,
      idempotencyKey: target.options?.idempotencyKey ?? randomUUID(),
      tags,
    },
  }
}

/**
 * Triggers the routed task(s) for a committed instance.
 *
 * @param instance - The instance as the store committed it.
 * @param event - The committed event.
 * @param task - The `task` option.
 * @returns The dispatch result.
 * @throws {TriggerDevWorkflowDispatchError} When routing or triggering fails.
 */
async function dispatch(
  instance: WorkflowInstance,
  event: TriggerDevWorkflowEvent,
  task: string | TriggerDevTaskRouter,
): Promise<TriggerDevDispatchResult> {
  let requests: TriggerDevTaskRequest[] = []
  try {
    requests = resolveTargets(task, event).map((target) => toTaskRequest(target, event))
    const { batchId, runs } = await triggerTasks(requests)
    return { instance, event, requests, runs, batchId }
  } catch (error) {
    const dispatchError = new TriggerDevWorkflowDispatchError(instance, event, requests, error)
    // Logged as well as thrown: the state change is already committed, so a
    // caller that swallows the error must not hide an untriggered task.
    getLogger().error(dispatchError.message)
    throw dispatchError
  }
}

/**
 * Builds a provider around a store resolver.
 *
 * @param resolveStore - Returns the durable store for each call.
 * @param task - The task id or router choosing what each event triggers.
 * @returns The provider.
 */
function buildProvider(
  resolveStore: () => WorkflowProvider,
  task: string | TriggerDevTaskRouter,
): TriggerDevWorkflowProvider {
  const built: TriggerDevWorkflowProvider = {
    name: 'trigger-dev',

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
    ): Promise<TriggerDevDispatchResult> {
      const store = resolveStore()
      // Fail BEFORE committing: an instance must never start without its task.
      requireTriggerSecretKey(DISPATCH_CAPABILITY)

      const instance = await store.startInstance(workflowId, data)
      const event: TriggerDevWorkflowStartedEvent = {
        type: 'instance.started',
        instanceId: instance.id,
        workflowId: instance.workflowId,
        state: instance.state,
        data: instance.data,
      }
      return dispatch(instance, event, task)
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
    ): Promise<TriggerDevDispatchResult> {
      const store = resolveStore()
      // Fail BEFORE committing: a transition must never land without its task.
      requireTriggerSecretKey(DISPATCH_CAPABILITY)

      // Read what the event needs BEFORE the write, so nothing after the
      // commit can fail except the dispatch itself.
      const before = await store.getInstance(instanceId)
      if (!before) throw new Error(`Workflow instance '${instanceId}' not found`)
      const workflow = await store.getWorkflow(before.workflowId)

      const instance = await store.transition(instanceId, action, data)
      const event: TriggerDevWorkflowTransitionedEvent = {
        type: 'instance.transitioned',
        instanceId: instance.id,
        workflowId: instance.workflowId,
        action,
        fromState: before.state,
        toState: instance.state,
        final: workflow?.states[instance.state]?.final === true,
        input: data ?? {},
        data: instance.data,
      }
      return dispatch(instance, event, task)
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

  triggerDevProviders.add(built)
  return built
}

/**
 * Creates a Trigger.dev workflow provider over an explicit durable store.
 *
 * @param options - The durable store and the task (id or router) each start and transition triggers.
 * @returns A provider to bond with `setProvider()` from `@molecule/api-workflow`.
 * @throws {TypeError} When `store` is not a durable WorkflowProvider or `task` is neither a non-empty string nor a function.
 */
export function createProvider(options: TriggerDevWorkflowOptions): TriggerDevWorkflowProvider {
  const store: unknown = options?.store
  assertStore(store)
  const task = options.task ?? TRIGGER_DEV_WORKFLOW_DEFAULT_TASK_ID
  if (typeof task !== 'function' && (typeof task !== 'string' || task.trim() === '')) {
    throw new TypeError(
      'The Trigger.dev workflow `task` option must be a non-empty task id or a router function',
    )
  }
  return buildProvider(() => store, task)
}

/**
 * Trigger.dev workflow provider implementing the {@link WorkflowProvider}
 * interface over the store set with {@link setWorkflowStore}, triggering the
 * `molecule-workflow` task for every start and transition. Every call throws a
 * clear error naming the fix until a store is set.
 */
export const provider: TriggerDevWorkflowProvider = buildProvider(() => {
  if (!configuredStore) throw new Error(MISSING_STORE_MESSAGE)
  return configuredStore
}, TRIGGER_DEV_WORKFLOW_DEFAULT_TASK_ID)
