/**
 * Tests for the Inngest workflow provider: delegation to the durable store,
 * commit-then-publish ordering, event payloads, dispatch failures, and the
 * store guards.
 *
 * The store is a small stateful in-memory `WorkflowProvider` standing in for
 * `@molecule/api-workflow-database`; `fetch` is stubbed.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrack, mockLogger } = vi.hoisted(() => ({
  mockTrack: vi.fn(),
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrack,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

import type {
  Workflow,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowProvider,
} from '@molecule/api-workflow'
import {
  getHistory,
  getState,
  setProvider,
  startInstance as coreStartInstance,
  transition as coreTransition,
} from '@molecule/api-workflow'

import { InngestApiError, sendInngestEvents } from '../client.js'
import {
  createProvider,
  getWorkflowEventNames,
  INNGEST_WORKFLOW_DEFAULT_EVENT_PREFIX,
  InngestWorkflowDispatchError,
} from '../provider.js'
import type { InngestEventPayload } from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ORDER_DEFINITION: WorkflowDefinition = {
  name: 'order-lifecycle',
  initialState: 'pending',
  states: {
    pending: { transitions: { confirm: { target: 'confirmed' }, cancel: { target: 'cancelled' } } },
    confirmed: { transitions: { deliver: { target: 'delivered' } } },
    cancelled: { transitions: {}, final: true },
    delivered: { transitions: {}, final: true },
  },
}

const TS = '2026-12-17T10:00:00.000Z'

/**
 * Builds a fresh in-memory durable store.
 *
 * @returns The store, with every method wrapped in `vi.fn`.
 */
function createMemoryStore(): WorkflowProvider {
  const workflows = new Map<string, Workflow>()
  const instances = new Map<string, WorkflowInstance>()
  const history: WorkflowEvent[] = []
  let seq = 0

  const requireInstance = (instanceId: string): WorkflowInstance => {
    const instance = instances.get(instanceId)
    if (!instance) throw new Error(`Workflow instance '${instanceId}' not found`)
    return instance
  }

  return {
    name: 'memory',
    createWorkflow: vi.fn(async (definition: WorkflowDefinition): Promise<Workflow> => {
      const workflow = { id: `wf-${++seq}`, ...definition, createdAt: TS, updatedAt: TS }
      workflows.set(workflow.id, workflow)
      return workflow
    }),
    getWorkflow: vi.fn(async (workflowId: string) => workflows.get(workflowId) ?? null),
    listWorkflows: vi.fn(async () => [...workflows.values()]),
    startInstance: vi.fn(async (workflowId: string, data?: Record<string, unknown>) => {
      const workflow = workflows.get(workflowId)
      if (!workflow) throw new Error(`Workflow '${workflowId}' not found`)
      const instance: WorkflowInstance = {
        id: `inst-${++seq}`,
        workflowId,
        state: workflow.initialState,
        data: data ?? {},
        createdAt: TS,
        updatedAt: TS,
      }
      instances.set(instance.id, instance)
      return instance
    }),
    getInstance: vi.fn(async (instanceId: string) => instances.get(instanceId) ?? null),
    transition: vi.fn(
      async (instanceId: string, action: string, data?: Record<string, unknown>) => {
        const instance = requireInstance(instanceId)
        const workflow = workflows.get(instance.workflowId)
        const target = workflow?.states[instance.state]?.transitions[action]?.target
        if (!target) {
          throw new Error(`Action '${action}' is not available from state '${instance.state}'`)
        }
        const next: WorkflowInstance = {
          ...instance,
          state: target,
          data: { ...instance.data, ...data },
          updatedAt: TS,
        }
        instances.set(instanceId, next)
        history.push({
          id: `evt-${++seq}`,
          instanceId,
          action,
          fromState: instance.state,
          toState: target,
          ...(data ? { data } : {}),
          createdAt: TS,
        })
        return next
      },
    ),
    getState: vi.fn(async (instanceId: string) => requireInstance(instanceId).state),
    getHistory: vi.fn(async (instanceId: string) =>
      history.filter((event) => event.instanceId === instanceId),
    ),
    getAvailableActions: vi.fn(async (instanceId: string) => {
      const instance = requireInstance(instanceId)
      return Object.keys(
        workflows.get(instance.workflowId)?.states[instance.state]?.transitions ?? {},
      )
    }),
  }
}

/**
 * Builds the Event API's success response.
 *
 * @param ids - The internal event ids to return.
 * @returns The response.
 */
const accepted = (...ids: string[]): Response =>
  new Response(JSON.stringify({ ids, status: 200 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads the events sent by one fetch call.
 *
 * @param index - Which fetch call to read (0-based).
 * @returns The URL and the parsed event batch.
 */
const sentAt = (index = 0): { url: string; events: InngestEventPayload[] } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call #${index} was not made`)
  return {
    url: String(call[0]),
    events: JSON.parse(String(call[1]?.body)) as InngestEventPayload[],
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

describe('@molecule/api-workflow-inngest provider', () => {
  const originalEnv = process.env
  let store: WorkflowProvider

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    delete process.env.INNGEST_EVENT_BASE_URL
    delete process.env.INNGEST_ENV
    process.env.INNGEST_EVENT_KEY = 'test-event-key'
    store = createMemoryStore()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  /**
   * Creates the order workflow in the store directly.
   *
   * @returns The workflow.
   */
  const seedWorkflow = (): Promise<Workflow> => store.createWorkflow(ORDER_DEFINITION)

  describe('getWorkflowEventNames', () => {
    it('derives the started/transitioned names from the prefix', () => {
      expect(INNGEST_WORKFLOW_DEFAULT_EVENT_PREFIX).toBe('molecule/workflow')
      expect(getWorkflowEventNames()).toEqual({
        started: 'molecule/workflow.instance.started',
        transitioned: 'molecule/workflow.instance.transitioned',
      })
      expect(getWorkflowEventNames('shop/orders')).toEqual({
        started: 'shop/orders.instance.started',
        transitioned: 'shop/orders.instance.transitioned',
      })
    })

    it.each([[''], ['has space'], ['x'.repeat(240)]])('rejects the prefix %j', (prefix) => {
      expect(() => getWorkflowEventNames(prefix)).toThrow(TypeError)
    })
  })

  describe('createProvider', () => {
    it('returns a full WorkflowProvider named "inngest" plus the dispatch methods', () => {
      const workflows = createProvider({ store })

      expect(workflows.name).toBe('inngest')
      for (const method of [
        'createWorkflow',
        'getWorkflow',
        'listWorkflows',
        'startInstance',
        'getInstance',
        'transition',
        'getState',
        'getHistory',
        'getAvailableActions',
        'startInstanceWithDispatch',
        'transitionWithDispatch',
      ] as const) {
        expect(typeof workflows[method]).toBe('function')
      }
    })

    it('rejects a missing or non-provider store', () => {
      expect(() => createProvider({} as unknown as { store: WorkflowProvider })).toThrow(
        'must be a WorkflowProvider',
      )
      expect(() =>
        createProvider({
          store: { name: 'half', getWorkflow: () => null } as unknown as WorkflowProvider,
        }),
      ).toThrow('must be a WorkflowProvider')
    })

    it('rejects an Inngest workflow provider as its own store', () => {
      const workflows = createProvider({ store })

      expect(() => createProvider({ store: workflows })).toThrow('cannot be its own store')
    })

    it('rejects an invalid eventPrefix', () => {
      expect(() => createProvider({ store, eventPrefix: 'bad prefix' })).toThrow(TypeError)
    })
  })

  describe('reads and definitions delegate to the store without calling Inngest', () => {
    it('createWorkflow / getWorkflow / listWorkflows', async () => {
      const workflows = createProvider({ store })

      const created = await workflows.createWorkflow(ORDER_DEFINITION)

      expect(store.createWorkflow).toHaveBeenCalledWith(ORDER_DEFINITION)
      await expect(workflows.getWorkflow(created.id)).resolves.toEqual(created)
      await expect(workflows.getWorkflow('missing')).resolves.toBeNull()
      await expect(workflows.listWorkflows()).resolves.toEqual([created])
      expect(store.getWorkflow).toHaveBeenCalledWith(created.id)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('getInstance / getState / getHistory / getAvailableActions', async () => {
      const workflow = await seedWorkflow()
      const instance = await store.startInstance(workflow.id, { orderId: '1' })
      const workflows = createProvider({ store })

      await expect(workflows.getInstance(instance.id)).resolves.toEqual(instance)
      await expect(workflows.getState(instance.id)).resolves.toBe('pending')
      await expect(workflows.getHistory(instance.id)).resolves.toEqual([])
      await expect(workflows.getAvailableActions(instance.id)).resolves.toEqual([
        'confirm',
        'cancel',
      ])
      expect(store.getState).toHaveBeenCalledWith(instance.id)
      expect(store.getHistory).toHaveBeenCalledWith(instance.id)
      expect(store.getAvailableActions).toHaveBeenCalledWith(instance.id)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('startInstance', () => {
    it('starts the instance in the store, then publishes <prefix>.instance.started', async () => {
      const workflow = await seedWorkflow()
      mockFetch.mockResolvedValueOnce(accepted('01HSTART'))
      const workflows = createProvider({ store })

      const instance = await workflows.startInstance(workflow.id, { orderId: '123' })

      expect(store.startInstance).toHaveBeenCalledWith(workflow.id, { orderId: '123' })
      expect(instance).toMatchObject({
        workflowId: workflow.id,
        state: 'pending',
        data: { orderId: '123' },
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, events } = sentAt()
      expect(url).toBe('https://inn.gs/e/test-event-key')
      expect(events).toHaveLength(1)
      const [event] = events
      expect(event?.name).toBe('molecule/workflow.instance.started')
      expect(event?.id).toMatch(
        new RegExp(`^molecule/workflow\\.instance\\.started:${instance.id}:${UUID}$`),
      )
      expect(typeof event?.ts).toBe('number')
      expect(event?.data).toEqual({
        instanceId: instance.id,
        workflowId: workflow.id,
        state: 'pending',
        data: { orderId: '123' },
      })
    })

    it('startInstanceWithDispatch returns the committed instance, the event and Inngest ids', async () => {
      const workflow = await seedWorkflow()
      mockFetch.mockResolvedValueOnce(accepted('01HSTART'))
      const workflows = createProvider({ store, eventPrefix: 'shop/orders' })

      const result = await workflows.startInstanceWithDispatch(workflow.id)

      expect(result.eventIds).toEqual(['01HSTART'])
      expect(result.instance.state).toBe('pending')
      expect(result.event.name).toBe('shop/orders.instance.started')
      expect(result.event.data).toMatchObject({ data: {} })
      expect(sentAt().events[0]).toEqual(result.event)
    })

    it('fails BEFORE starting anything when INNGEST_EVENT_KEY is missing', async () => {
      const workflow = await seedWorkflow()
      delete process.env.INNGEST_EVENT_KEY
      const workflows = createProvider({ store })

      const error = await workflows.startInstance(workflow.id).catch((caught: unknown) => caught)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('INNGEST_EVENT_KEY')
      expect(store.startInstance).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('propagates a store failure without publishing', async () => {
      const workflows = createProvider({ store })

      await expect(workflows.startInstance('missing')).rejects.toThrow(
        "Workflow 'missing' not found",
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('transition', () => {
    it('transitions in the store, then publishes <prefix>.instance.transitioned', async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id, { orderId: '123' })
      mockFetch.mockResolvedValueOnce(accepted('01HTRANSITION'))
      const workflows = createProvider({ store })

      const instance = await workflows.transition(started.id, 'confirm', { confirmedBy: 'ops' })

      expect(store.transition).toHaveBeenCalledWith(started.id, 'confirm', { confirmedBy: 'ops' })
      expect(instance.state).toBe('confirmed')
      const [event] = sentAt().events
      expect(event?.name).toBe('molecule/workflow.instance.transitioned')
      expect(event?.id).toMatch(
        new RegExp(`^molecule/workflow\\.instance\\.transitioned:${started.id}:${UUID}$`),
      )
      expect(event?.data).toEqual({
        instanceId: started.id,
        workflowId: workflow.id,
        action: 'confirm',
        fromState: 'pending',
        toState: 'confirmed',
        final: false,
        input: { confirmedBy: 'ops' },
        data: { orderId: '123', confirmedBy: 'ops' },
      })
    })

    it('marks a transition into a final state and defaults input to {}', async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id)
      mockFetch.mockResolvedValueOnce(accepted('01HCANCEL'))
      const workflows = createProvider({ store })

      const result = await workflows.transitionWithDispatch(started.id, 'cancel')

      expect(result.eventIds).toEqual(['01HCANCEL'])
      expect(result.event.data).toMatchObject({
        fromState: 'pending',
        toState: 'cancelled',
        final: true,
        input: {},
      })
    })

    it('gives every published event a fresh id', async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id)
      mockFetch.mockImplementation(async () => accepted('x'))
      const workflows = createProvider({ store })

      const first = await workflows.transitionWithDispatch(started.id, 'confirm')
      const second = await workflows.transitionWithDispatch(started.id, 'deliver')

      expect(first.event.id).not.toBe(second.event.id)
      expect(second.event.data).toMatchObject({
        fromState: 'confirmed',
        toState: 'delivered',
        final: true,
      })
    })

    it('fails BEFORE committing when INNGEST_EVENT_KEY is missing', async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id)
      process.env.INNGEST_EVENT_KEY = '  '
      const workflows = createProvider({ store })

      const error = await workflows
        .transition(started.id, 'confirm')
        .catch((caught: unknown) => caught)

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(store.transition).not.toHaveBeenCalled()
      await expect(store.getState(started.id)).resolves.toBe('pending')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws for an unknown instance without committing or publishing', async () => {
      const workflows = createProvider({ store })

      await expect(workflows.transition('nope', 'confirm')).rejects.toThrow(
        "Workflow instance 'nope' not found",
      )
      expect(store.transition).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("propagates the store's rejection of an illegal action without publishing", async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id)
      const workflows = createProvider({ store })

      await expect(workflows.transition(started.id, 'deliver')).rejects.toThrow(
        "Action 'deliver' is not available from state 'pending'",
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws InngestWorkflowDispatchError after the commit when Inngest rejects the event', async () => {
      const workflow = await seedWorkflow()
      const started = await store.startInstance(workflow.id)
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'internal error', status: 500 }), { status: 500 }),
      )
      const workflows = createProvider({ store })

      const error = (await workflows
        .transition(started.id, 'confirm')
        .catch((caught: unknown) => caught)) as InngestWorkflowDispatchError

      expect(error).toBeInstanceOf(InngestWorkflowDispatchError)
      expect(error.name).toBe('InngestWorkflowDispatchError')
      expect(error.instance).toMatchObject({ id: started.id, state: 'confirmed' })
      expect(error.event.name).toBe('molecule/workflow.instance.transitioned')
      expect(error.cause).toBeInstanceOf(InngestApiError)
      expect(error.message).toContain(`'${started.id}' was saved in state 'confirmed'`)
      expect(error.message).toContain('Re-send error.event with sendInngestEvents()')
      // The state change is committed — the store is the source of truth.
      await expect(store.getState(started.id)).resolves.toBe('confirmed')
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({
          bond: 'workflow-inngest',
          operation: 'send',
          detail: 'HTTP 500',
        }),
      )
      expect(mockLogger.error).toHaveBeenCalledWith(error.message)

      // Re-sending the carried event keeps its idempotency id.
      mockFetch.mockResolvedValueOnce(accepted('01HRETRY'))
      await expect(sendInngestEvents(error.event)).resolves.toEqual({
        ids: ['01HRETRY'],
        status: 200,
      })
      expect(sentAt(1).events[0]?.id).toBe(error.event.id)
    })

    it('wraps a network failure during the publish the same way', async () => {
      const workflow = await seedWorkflow()
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)
      const workflows = createProvider({ store })

      const error = (await workflows
        .startInstance(workflow.id)
        .catch((caught: unknown) => caught)) as InngestWorkflowDispatchError

      expect(error).toBeInstanceOf(InngestWorkflowDispatchError)
      expect(error.cause).toBe(networkError)
      expect(error.instance.state).toBe('pending')
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'workflow-inngest',
        operation: 'send',
        error: networkError,
      })
    })
  })

  describe('bonded through @molecule/api-workflow', () => {
    it('drives starts and transitions from the core convenience functions', async () => {
      const workflow = await seedWorkflow()
      mockFetch.mockImplementation(async () => accepted('01HCORE'))
      setProvider(createProvider({ store }))

      const instance = await coreStartInstance(workflow.id, { orderId: '9' })
      await coreTransition(instance.id, 'confirm')

      await expect(getState(instance.id)).resolves.toBe('confirmed')
      await expect(getHistory(instance.id)).resolves.toMatchObject([
        { fromState: 'pending', toState: 'confirmed', action: 'confirm' },
      ])
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(sentAt(0).events[0]?.name).toBe('molecule/workflow.instance.started')
      expect(sentAt(1).events[0]?.name).toBe('molecule/workflow.instance.transitioned')
    })
  })

  describe('the default provider export', () => {
    beforeEach(() => {
      vi.resetModules()
    })

    it('throws a message naming the fix until a store is set, then delegates to it', async () => {
      const { provider, setWorkflowStore } = await import('../provider.js')

      expect(provider.name).toBe('inngest')
      await expect(provider.listWorkflows()).rejects.toThrow(/no durable store.*setWorkflowStore/s)

      setWorkflowStore(store)
      await expect(provider.listWorkflows()).resolves.toEqual([])
      expect(store.listWorkflows).toHaveBeenCalledTimes(1)

      const workflow = await seedWorkflow()
      mockFetch.mockResolvedValueOnce(accepted('01HDEFAULT'))
      const instance = await provider.startInstance(workflow.id)
      expect(instance.state).toBe('pending')
      expect(sentAt().events[0]?.name).toBe('molecule/workflow.instance.started')
    })

    it('setWorkflowStore rejects a non-provider and an Inngest provider', async () => {
      const { createProvider: create, provider, setWorkflowStore } = await import('../provider.js')

      expect(() => setWorkflowStore({} as WorkflowProvider)).toThrow('must be a WorkflowProvider')
      expect(() => setWorkflowStore(provider)).toThrow('cannot be its own store')
      expect(() => setWorkflowStore(create({ store }))).toThrow('cannot be its own store')
    })
  })
})
