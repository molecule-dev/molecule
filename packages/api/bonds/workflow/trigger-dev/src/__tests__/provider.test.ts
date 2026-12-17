/**
 * Tests for the Trigger.dev workflow provider: store delegation, commit-then-trigger
 * dispatch, task routing, and dispatch failures.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type {
  StateDefinition,
  Workflow,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowProvider,
} from '@molecule/api-workflow'

import { TriggerDevApiError, triggerTasks } from '../client.js'
import {
  createProvider,
  provider,
  TRIGGER_DEV_WORKFLOW_DEFAULT_TASK_ID,
  TriggerDevWorkflowDispatchError,
} from '../provider.js'
import type { TriggerDevWorkflowEvent } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/**
 * Builds a JSON `Response` the way Trigger.dev answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads one request sent to Trigger.dev.
 * @param index - Which fetch call to read.
 * @returns The URL and parsed JSON body.
 */
const requestAt = (index = 0) => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return { url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> }
}

const ORDER_STATES: Record<string, StateDefinition> = {
  pending: { transitions: { confirm: { target: 'confirmed' } } },
  confirmed: { transitions: { ship: { target: 'shipped' } } },
  shipped: { transitions: { deliver: { target: 'delivered' } } },
  delivered: { final: true, transitions: {} },
}

/**
 * Builds a fresh fake durable store — an in-memory state machine whose methods
 * are spies — holding one workflow (`wf_1`).
 * @returns The store.
 */
const makeStore = () => {
  const workflows = new Map<string, Workflow>()
  const instances = new Map<string, WorkflowInstance>()
  const history: WorkflowEvent[] = []
  let sequence = 0
  const now = '2026-12-17T10:00:00.000Z'
  workflows.set('wf_1', {
    id: 'wf_1',
    name: 'order-lifecycle',
    initialState: 'pending',
    states: ORDER_STATES,
    createdAt: now,
    updatedAt: now,
  })

  return {
    name: 'fake-store',
    createWorkflow: vi.fn(async (definition: WorkflowDefinition) => {
      const workflow = { id: `wf_${++sequence + 1}`, ...definition, createdAt: now, updatedAt: now }
      workflows.set(workflow.id, workflow)
      return workflow
    }),
    getWorkflow: vi.fn(async (id: string) => workflows.get(id) ?? null),
    listWorkflows: vi.fn(async () => [...workflows.values()]),
    startInstance: vi.fn(async (workflowId: string, data?: Record<string, unknown>) => {
      const workflow = workflows.get(workflowId)
      if (!workflow) throw new Error(`Workflow '${workflowId}' not found`)
      const instance: WorkflowInstance = {
        id: `inst_${++sequence}`,
        workflowId,
        state: workflow.initialState,
        data: data ?? {},
        createdAt: now,
        updatedAt: now,
      }
      instances.set(instance.id, instance)
      return { ...instance }
    }),
    getInstance: vi.fn(async (id: string) => {
      const instance = instances.get(id)
      return instance ? { ...instance } : null
    }),
    transition: vi.fn(async (id: string, action: string, data?: Record<string, unknown>) => {
      const instance = instances.get(id)
      if (!instance) throw new Error(`Workflow instance '${id}' not found`)
      const workflow = workflows.get(instance.workflowId)
      const target = workflow?.states[instance.state]?.transitions[action]?.target
      if (!target) {
        throw new Error(`Action '${action}' is not available from state '${instance.state}'`)
      }
      history.push({
        id: `ev_${history.length + 1}`,
        instanceId: id,
        action,
        fromState: instance.state,
        toState: target,
        data,
        createdAt: now,
      })
      const next = { ...instance, state: target, data: { ...instance.data, ...data } }
      instances.set(id, next)
      return { ...next }
    }),
    getState: vi.fn(async (id: string) => instances.get(id)?.state ?? 'missing'),
    getHistory: vi.fn(async (id: string) => history.filter((event) => event.instanceId === id)),
    getAvailableActions: vi.fn(async (id: string) => {
      const instance = instances.get(id)
      const state = instance
        ? workflows.get(instance.workflowId)?.states[instance.state]
        : undefined
      return state ? Object.keys(state.transitions) : []
    }),
  } satisfies WorkflowProvider
}

describe('Trigger.dev workflow provider', () => {
  const originalEnv = process.env
  let store: ReturnType<typeof makeStore>

  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(getLogger).mockReturnValue(logger)
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv, TRIGGER_SECRET_KEY: 'tr_dev_test_key' }
    delete process.env.TRIGGER_API_URL
    store = makeStore()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('shape', () => {
    it('exports a provider and a factory implementing WorkflowProvider plus the dispatch methods', () => {
      const methods = [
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
      ] as const
      const created = createProvider({ store })
      for (const candidate of [provider, created]) {
        expect(candidate.name).toBe('trigger-dev')
        for (const method of methods) expect(typeof candidate[method]).toBe('function')
      }
      expect(TRIGGER_DEV_WORKFLOW_DEFAULT_TASK_ID).toBe('molecule-workflow')
    })

    it('rejects a store that is not a WorkflowProvider, or is a Trigger.dev provider', () => {
      expect(() => createProvider({ store: {} as WorkflowProvider })).toThrow(TypeError)
      expect(() => createProvider({ store: null as unknown as WorkflowProvider })).toThrow(
        'must be a WorkflowProvider',
      )
      expect(() => createProvider({ store: createProvider({ store }) })).toThrow(
        'cannot be its own store',
      )
    })

    it('rejects a task option that is neither a non-empty id nor a function', () => {
      expect(() => createProvider({ store, task: ' ' })).toThrow(TypeError)
      expect(() => createProvider({ store, task: 42 as unknown as string })).toThrow(
        'non-empty task id or a router function',
      )
    })
  })

  describe('store delegation', () => {
    it('reads and writes definitions, instances and history through the store', async () => {
      const workflows = createProvider({ store })
      const definition: WorkflowDefinition = {
        name: 'review',
        initialState: 'draft',
        states: { draft: { transitions: {} } },
      }

      const created = await workflows.createWorkflow(definition)
      expect(store.createWorkflow).toHaveBeenCalledWith(definition)
      await expect(workflows.getWorkflow(created.id)).resolves.toEqual(created)
      expect(store.getWorkflow).toHaveBeenCalledWith(created.id)
      await expect(workflows.listWorkflows()).resolves.toHaveLength(2)

      const { id } = await store.startInstance('wf_1', { orderId: '1' })
      await expect(workflows.getInstance(id)).resolves.toMatchObject({ id, state: 'pending' })
      await expect(workflows.getState(id)).resolves.toBe('pending')
      await expect(workflows.getAvailableActions(id)).resolves.toEqual(['confirm'])
      await expect(workflows.getHistory(id)).resolves.toEqual([])
      expect(store.getHistory).toHaveBeenCalledWith(id)
      // Reads never touch Trigger.dev, so they need no secret key.
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('startInstance', () => {
    it('commits to the store, then triggers the default task with the started event', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_1' }))
      const workflows = createProvider({ store })

      const instance = await workflows.startInstance('wf_1', { orderId: '123' })

      expect(instance).toMatchObject({ id: 'inst_1', workflowId: 'wf_1', state: 'pending' })
      expect(store.startInstance).toHaveBeenCalledWith('wf_1', { orderId: '123' })
      expect(store.startInstance.mock.invocationCallOrder[0]).toBeLessThan(
        mockFetch.mock.invocationCallOrder[0] ?? 0,
      )
      const { url, body } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v1/tasks/molecule-workflow/trigger')
      expect(body).toEqual({
        payload: {
          type: 'instance.started',
          instanceId: 'inst_1',
          workflowId: 'wf_1',
          state: 'pending',
          data: { orderId: '123' },
        },
        options: {
          idempotencyKey: expect.stringMatching(UUID),
          tags: ['workflow:wf_1', 'instance:inst_1'],
        },
      })
    })

    it('returns the committed instance, the event, the requests and the runs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_1' }))
      const workflows = createProvider({ store, task: 'order-events' })

      const result = await workflows.startInstanceWithDispatch('wf_1')

      expect(result.instance).toMatchObject({ id: 'inst_1', state: 'pending', data: {} })
      expect(result.event).toEqual({
        type: 'instance.started',
        instanceId: 'inst_1',
        workflowId: 'wf_1',
        state: 'pending',
        data: {},
      })
      expect(result.runs).toEqual([{ runId: 'run_1', taskId: 'order-events' }])
      expect(result.batchId).toBeNull()
      expect(result.requests).toEqual([
        {
          taskId: 'order-events',
          payload: result.event,
          options: {
            idempotencyKey: expect.stringMatching(UUID),
            tags: ['workflow:wf_1', 'instance:inst_1'],
          },
        },
      ])
      expect(requestAt().url).toBe('https://api.trigger.dev/api/v1/tasks/order-events/trigger')
    })

    it('checks TRIGGER_SECRET_KEY before committing anything', async () => {
      delete process.env.TRIGGER_SECRET_KEY
      const workflows = createProvider({ store })

      await expect(workflows.startInstance('wf_1')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(store.startInstance).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('propagates a store failure without triggering anything', async () => {
      const workflows = createProvider({ store })

      await expect(workflows.startInstance('wf_missing')).rejects.toThrow("'wf_missing' not found")
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('transition', () => {
    it('commits the transition, then triggers with from/to state, input and full data', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_2' }))
      const workflows = createProvider({ store })
      const { id } = await store.startInstance('wf_1', { orderId: '123' })

      const instance = await workflows.transition(id, 'confirm', { paid: true })

      expect(instance).toMatchObject({
        id,
        state: 'confirmed',
        data: { orderId: '123', paid: true },
      })
      expect(store.transition).toHaveBeenCalledWith(id, 'confirm', { paid: true })
      expect(store.transition.mock.invocationCallOrder[0]).toBeLessThan(
        mockFetch.mock.invocationCallOrder[0] ?? 0,
      )
      expect(requestAt().body.payload).toEqual({
        type: 'instance.transitioned',
        instanceId: id,
        workflowId: 'wf_1',
        action: 'confirm',
        fromState: 'pending',
        toState: 'confirmed',
        final: false,
        input: { paid: true },
        data: { orderId: '123', paid: true },
      })
    })

    it('marks a transition into a final state and sends {} as input when none is given', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, { id: 'run_x' }))
      const workflows = createProvider({ store })
      const { id } = await store.startInstance('wf_1')
      await workflows.transition(id, 'confirm')
      await workflows.transition(id, 'ship')

      const result = await workflows.transitionWithDispatch(id, 'deliver')

      expect(result.event).toMatchObject({
        type: 'instance.transitioned',
        fromState: 'shipped',
        toState: 'delivered',
        final: true,
        input: {},
      })
      expect(result.instance.state).toBe('delivered')
    })

    it('checks TRIGGER_SECRET_KEY before reading or committing anything', async () => {
      const { id } = await store.startInstance('wf_1')
      delete process.env.TRIGGER_SECRET_KEY
      const workflows = createProvider({ store })

      await expect(workflows.transition(id, 'confirm')).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(store.transition).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an unknown instance without committing or triggering', async () => {
      const workflows = createProvider({ store })

      await expect(workflows.transition('inst_nope', 'confirm')).rejects.toThrow(
        "Workflow instance 'inst_nope' not found",
      )
      expect(store.transition).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('propagates an action the store refuses, without triggering', async () => {
      const workflows = createProvider({ store })
      const { id } = await store.startInstance('wf_1')

      await expect(workflows.transition(id, 'deliver')).rejects.toThrow(
        "Action 'deliver' is not available from state 'pending'",
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('task routing', () => {
    it('passes each committed event to the router and triggers nothing when it returns null', async () => {
      const router = vi.fn((_event: TriggerDevWorkflowEvent) => null)
      const workflows = createProvider({ store, task: router })

      const result = await workflows.startInstanceWithDispatch('wf_1', { a: 1 })

      expect(router).toHaveBeenCalledExactlyOnceWith(result.event)
      expect(result).toMatchObject({ requests: [], runs: [], batchId: null })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats undefined and an empty list as nothing to trigger', async () => {
      const results = await Promise.all([
        createProvider({ store, task: () => undefined }).startInstanceWithDispatch('wf_1'),
        createProvider({ store, task: () => [] }).startInstanceWithDispatch('wf_1'),
      ])

      for (const result of results) expect(result.runs).toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('triggers the task a router picks for a transition', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_ship' }))
      const workflows = createProvider({
        store,
        task: (event) =>
          event.type === 'instance.transitioned' && event.toState === 'confirmed'
            ? 'charge-card'
            : null,
      })
      const started = await workflows.startInstanceWithDispatch('wf_1')
      expect(started.runs).toEqual([])

      const result = await workflows.transitionWithDispatch(started.instance.id, 'confirm')

      expect(result.runs).toEqual([{ runId: 'run_ship', taskId: 'charge-card' }])
      expect(requestAt().url).toBe('https://api.trigger.dev/api/v1/tasks/charge-card/trigger')
    })

    it('sends several routes as one batch, merging route options with the bond defaults', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { batchId: 'batch_1', runs: ['r1', 'r2'] }))
      const workflows = createProvider({
        store,
        task: () => [
          'send-email',
          {
            taskId: 'audit',
            options: { queue: 'low', tags: ['user_1'], idempotencyKey: 'audit-once' },
          },
        ],
      })

      const result = await workflows.startInstanceWithDispatch('wf_1')

      expect(result.batchId).toBe('batch_1')
      expect(result.runs).toEqual([
        { runId: 'r1', taskId: 'send-email' },
        { runId: 'r2', taskId: 'audit' },
      ])
      const { url, body } = requestAt()
      expect(url).toBe('https://api.trigger.dev/api/v1/tasks/batch')
      expect(body).toEqual({
        items: [
          {
            task: 'send-email',
            payload: result.event,
            options: {
              idempotencyKey: expect.stringMatching(UUID),
              tags: ['workflow:wf_1', 'instance:inst_1'],
            },
          },
          {
            task: 'audit',
            payload: result.event,
            options: {
              idempotencyKey: 'audit-once',
              queue: { name: 'low' },
              tags: ['user_1', 'workflow:wf_1', 'instance:inst_1'],
            },
          },
        ],
      })
    })

    it('adds instance tags only while there is room and they fit', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_tags' }))
      const nineTags = Array.from({ length: 9 }, (_, index) => `t_${index}`)
      const workflows = createProvider({
        store,
        task: () => ({ taskId: 'tagged', options: { tags: nineTags } }),
      })

      await workflows.startInstanceWithDispatch('wf_1')

      expect((requestAt().body.options as Record<string, unknown>).tags).toEqual([
        ...nineTags,
        'workflow:wf_1',
      ])
    })

    it('skips an instance tag longer than Trigger.dev accepts', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_long' }))
      const longId = `inst_${'x'.repeat(130)}`
      vi.mocked(store.startInstance).mockResolvedValueOnce({
        id: longId,
        workflowId: 'wf_1',
        state: 'pending',
        data: {},
        createdAt: '',
        updatedAt: '',
      })
      const workflows = createProvider({ store })

      await workflows.startInstance('wf_1')

      expect((requestAt().body.options as Record<string, unknown>).tags).toEqual(['workflow:wf_1'])
    })
  })

  describe('dispatch failures', () => {
    it('throws TriggerDevWorkflowDispatchError carrying the committed instance and unsent requests', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { error: 'Task not found' }))
      const workflows = createProvider({ store })

      const error = await workflows.startInstance('wf_1').catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(TriggerDevWorkflowDispatchError)
      const dispatchError = error as TriggerDevWorkflowDispatchError
      expect(dispatchError.name).toBe('TriggerDevWorkflowDispatchError')
      expect(dispatchError.instance).toMatchObject({ id: 'inst_1', state: 'pending' })
      expect(dispatchError.event.type).toBe('instance.started')
      expect(dispatchError.requests).toHaveLength(1)
      expect(dispatchError.requests[0]?.taskId).toBe('molecule-workflow')
      expect(dispatchError.cause).toBeInstanceOf(TriggerDevApiError)
      expect(dispatchError.message).toContain("saved in state 'pending'")
      expect(dispatchError.message).toContain("'molecule-workflow'")
      expect(dispatchError.message).toContain('Do not repeat the start')
      expect(dispatchError).not.toHaveProperty('statusCode')
      // The state change is committed — the store still has the instance.
      await expect(store.getInstance('inst_1')).resolves.toMatchObject({ state: 'pending' })
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(dispatchError.message)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'workflow-trigger-dev',
        operation: 'triggerTask',
        error: { name: 'TriggerDevHttp404' },
      })
    })

    it('lets error.requests be re-sent with the same idempotency key', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(400, { error: 'Bad request' }))
        .mockResolvedValueOnce(jsonResponse(200, { id: 'run_resent' }))
      const workflows = createProvider({ store })
      const { id } = await store.startInstance('wf_1')

      const error = (await workflows
        .transition(id, 'confirm')
        .catch((caught: unknown) => caught)) as TriggerDevWorkflowDispatchError
      expect(error.message).toContain('Do not repeat the transition')
      expect(error.instance.state).toBe('confirmed')

      await expect(triggerTasks(error.requests)).resolves.toEqual({
        batchId: null,
        runs: [{ runId: 'run_resent', taskId: 'molecule-workflow' }],
      })
      const firstKey = (requestAt(0).body.options as Record<string, unknown>).idempotencyKey
      expect((requestAt(1).body.options as Record<string, unknown>).idempotencyKey).toBe(firstKey)
    })

    it('reports a throwing router as a dispatch error with nothing sent', async () => {
      const workflows = createProvider({
        store,
        task: () => {
          throw new Error('router bug')
        },
      })

      const error = (await workflows
        .startInstance('wf_1')
        .catch((caught: unknown) => caught)) as TriggerDevWorkflowDispatchError

      expect(error).toBeInstanceOf(TriggerDevWorkflowDispatchError)
      expect(error.requests).toEqual([])
      expect(error.message).toContain('router bug')
      expect(error.message).toContain('Fix the task router')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(store.startInstance).toHaveBeenCalledTimes(1)
    })

    it('reports an invalid route from the router as a dispatch error', async () => {
      const workflows = createProvider({ store, task: () => ({ taskId: '' }) })

      const error = (await workflows
        .startInstance('wf_1')
        .catch((caught: unknown) => caught)) as TriggerDevWorkflowDispatchError

      expect(error).toBeInstanceOf(TriggerDevWorkflowDispatchError)
      expect(error.cause).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('default provider', () => {
    it('throws a message naming the fix until a store is set, then delegates to it', async () => {
      vi.resetModules()
      const fresh = await import('../provider.js')

      await expect(fresh.provider.getWorkflow('wf_1')).rejects.toThrow('has no durable store')
      await expect(fresh.provider.startInstance('wf_1')).rejects.toThrow('setWorkflowStore')
      expect(mockFetch).not.toHaveBeenCalled()

      expect(() => fresh.setWorkflowStore({} as WorkflowProvider)).toThrow(TypeError)
      expect(() => fresh.setWorkflowStore(fresh.provider)).toThrow('cannot be its own store')

      fresh.setWorkflowStore(store)
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'run_default' }))
      await expect(fresh.provider.getWorkflow('wf_1')).resolves.toMatchObject({ id: 'wf_1' })
      const result = await fresh.provider.startInstanceWithDispatch('wf_1')
      expect(result.runs).toEqual([{ runId: 'run_default', taskId: 'molecule-workflow' }])
    })
  })
})
