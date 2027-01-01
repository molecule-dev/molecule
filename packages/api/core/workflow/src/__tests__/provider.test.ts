import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProviderModule from '../provider.js'
import type { WorkflowProvider } from '../types.js'

let setProvider: typeof ProviderModule.setProvider
let getProvider: typeof ProviderModule.getProvider
let hasProvider: typeof ProviderModule.hasProvider
let createWorkflow: typeof ProviderModule.createWorkflow
let getWorkflow: typeof ProviderModule.getWorkflow
let listWorkflows: typeof ProviderModule.listWorkflows
let startInstance: typeof ProviderModule.startInstance
let getInstance: typeof ProviderModule.getInstance
let transition: typeof ProviderModule.transition
let getState: typeof ProviderModule.getState
let getHistory: typeof ProviderModule.getHistory
let getAvailableActions: typeof ProviderModule.getAvailableActions

function makeMockProvider(overrides: Partial<WorkflowProvider> = {}): WorkflowProvider {
  return {
    name: 'test',
    createWorkflow: vi.fn(),
    getWorkflow: vi.fn(),
    listWorkflows: vi.fn(),
    startInstance: vi.fn(),
    getInstance: vi.fn(),
    transition: vi.fn(),
    getState: vi.fn(),
    getHistory: vi.fn(),
    getAvailableActions: vi.fn(),
    ...overrides,
  }
}

describe('workflow provider', () => {
  beforeEach(async () => {
    vi.resetModules()
    const providerModule = await import('../provider.js')
    setProvider = providerModule.setProvider
    getProvider = providerModule.getProvider
    hasProvider = providerModule.hasProvider
    createWorkflow = providerModule.createWorkflow
    getWorkflow = providerModule.getWorkflow
    listWorkflows = providerModule.listWorkflows
    startInstance = providerModule.startInstance
    getInstance = providerModule.getInstance
    transition = providerModule.transition
    getState = providerModule.getState
    getHistory = providerModule.getHistory
    getAvailableActions = providerModule.getAvailableActions
  })

  describe('provider management', () => {
    it('should throw when no provider is set', () => {
      expect(() => getProvider()).toThrow(
        "Workflow provider not configured. Bond one first using bond('workflow', provider).",
      )
    })

    it('should return false when no provider is configured', () => {
      expect(hasProvider()).toBe(false)
    })

    it('should set and get provider', () => {
      const mockProvider = makeMockProvider()
      setProvider(mockProvider)
      expect(getProvider()).toBe(mockProvider)
    })

    it('should return true when provider is configured', () => {
      setProvider(makeMockProvider())
      expect(hasProvider()).toBe(true)
    })
  })

  describe('createWorkflow', () => {
    it('should throw when no provider is set', async () => {
      await expect(
        createWorkflow({ name: 'test', initialState: 'start', states: {} }),
      ).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const definition = {
        name: 'order',
        initialState: 'pending',
        states: {
          pending: { transitions: { confirm: { target: 'confirmed' } } },
          confirmed: { transitions: {}, final: true },
        },
      }
      const expected = {
        id: 'wf-1',
        ...definition,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }

      const mockCreate = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ createWorkflow: mockCreate }))

      const result = await createWorkflow(definition)

      expect(mockCreate).toHaveBeenCalledWith(definition)
      expect(result).toBe(expected)
    })
  })

  describe('getWorkflow', () => {
    it('should throw when no provider is set', async () => {
      await expect(getWorkflow('wf-1')).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const expected = {
        id: 'wf-1',
        name: 'test',
        initialState: 'start',
        states: {},
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }
      const mockGet = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ getWorkflow: mockGet }))

      const result = await getWorkflow('wf-1')

      expect(mockGet).toHaveBeenCalledWith('wf-1')
      expect(result).toBe(expected)
    })

    it('should return null when not found', async () => {
      const mockGet = vi.fn().mockResolvedValue(null)
      setProvider(makeMockProvider({ getWorkflow: mockGet }))

      const result = await getWorkflow('missing')

      expect(result).toBeNull()
    })
  })

  describe('listWorkflows', () => {
    it('should throw when no provider is set', async () => {
      await expect(listWorkflows()).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const expected = [
        {
          id: 'wf-1',
          name: 'test',
          initialState: 'start',
          states: {},
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        },
      ]
      const mockList = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ listWorkflows: mockList }))

      const result = await listWorkflows()

      expect(result).toBe(expected)
    })
  })

  describe('startInstance', () => {
    it('should throw when no provider is set', async () => {
      await expect(startInstance('wf-1')).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const expected = {
        id: 'inst-1',
        workflowId: 'wf-1',
        state: 'pending',
        data: { orderId: '123' },
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }
      const mockStart = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ startInstance: mockStart }))

      const result = await startInstance('wf-1', { orderId: '123' })

      expect(mockStart).toHaveBeenCalledWith('wf-1', { orderId: '123' })
      expect(result).toBe(expected)
    })

    it('should work without initial data', async () => {
      const expected = {
        id: 'inst-1',
        workflowId: 'wf-1',
        state: 'start',
        data: {},
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }
      const mockStart = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ startInstance: mockStart }))

      const result = await startInstance('wf-1')

      expect(mockStart).toHaveBeenCalledWith('wf-1', undefined)
      expect(result).toBe(expected)
    })
  })

  describe('getInstance', () => {
    it('should throw when no provider is set', async () => {
      await expect(getInstance('inst-1')).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const expected = {
        id: 'inst-1',
        workflowId: 'wf-1',
        state: 'pending',
        data: {},
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }
      const mockGet = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ getInstance: mockGet }))

      const result = await getInstance('inst-1')

      expect(mockGet).toHaveBeenCalledWith('inst-1')
      expect(result).toBe(expected)
    })

    it('should return null when not found', async () => {
      const mockGet = vi.fn().mockResolvedValue(null)
      setProvider(makeMockProvider({ getInstance: mockGet }))

      expect(await getInstance('missing')).toBeNull()
    })
  })

  describe('transition', () => {
    it('should throw when no provider is set', async () => {
      await expect(transition('inst-1', 'confirm')).rejects.toThrow(
        'Workflow provider not configured',
      )
    })

    it('should delegate to provider', async () => {
      const expected = {
        id: 'inst-1',
        workflowId: 'wf-1',
        state: 'confirmed',
        data: {},
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      }
      const mockTransition = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ transition: mockTransition }))

      const result = await transition('inst-1', 'confirm', { note: 'approved' })

      expect(mockTransition).toHaveBeenCalledWith('inst-1', 'confirm', { note: 'approved' })
      expect(result).toBe(expected)
    })
  })

  describe('getState', () => {
    it('should throw when no provider is set', async () => {
      await expect(getState('inst-1')).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const mockGetState = vi.fn().mockResolvedValue('confirmed')
      setProvider(makeMockProvider({ getState: mockGetState }))

      const result = await getState('inst-1')

      expect(mockGetState).toHaveBeenCalledWith('inst-1')
      expect(result).toBe('confirmed')
    })
  })

  describe('getHistory', () => {
    it('should throw when no provider is set', async () => {
      await expect(getHistory('inst-1')).rejects.toThrow('Workflow provider not configured')
    })

    it('should delegate to provider', async () => {
      const expected = [
        {
          id: 'evt-1',
          instanceId: 'inst-1',
          action: 'confirm',
          fromState: 'pending',
          toState: 'confirmed',
          createdAt: '2024-01-01T00:00:00Z',
        },
      ]
      const mockGetHistory = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ getHistory: mockGetHistory }))

      const result = await getHistory('inst-1')

      expect(mockGetHistory).toHaveBeenCalledWith('inst-1')
      expect(result).toBe(expected)
    })
  })

  describe('getAvailableActions', () => {
    it('should throw when no provider is set', async () => {
      await expect(getAvailableActions('inst-1')).rejects.toThrow(
        'Workflow provider not configured',
      )
    })

    it('should delegate to provider', async () => {
      const expected = ['confirm', 'cancel']
      const mockGetActions = vi.fn().mockResolvedValue(expected)
      setProvider(makeMockProvider({ getAvailableActions: mockGetActions }))

      const result = await getAvailableActions('inst-1')

      expect(mockGetActions).toHaveBeenCalledWith('inst-1')
      expect(result).toBe(expected)
    })

    it('supports automation run lifecycle transitions, failed commit recovery, and stale-run reconciliation', async () => {
      let state = 'queued'
      let updatedAt = '2026-01-01T00:00:00Z'
      const mockTransition = vi.fn(
        async (id: string, action: string, data?: Record<string, unknown>) => {
          if (state === 'queued' && action === 'start') {
            state = 'running'
          } else if (
            state === 'running' &&
            (action === 'succeed' || action === 'skip' || action === 'fail')
          ) {
            state = action === 'succeed' ? 'succeeded' : action === 'skip' ? 'skipped' : 'failed'
          } else {
            throw new Error(`Invalid transition ${action} from ${state}`)
          }
          updatedAt = '2026-01-01T00:01:00Z'
          return {
            id,
            workflowId: 'wf-run',
            state,
            data: data ?? {},
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt,
          }
        },
      )
      const mockGetInstance = vi.fn(async (id: string) => ({
        id,
        workflowId: 'wf-run',
        state,
        data: {},
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt,
      }))

      setProvider(
        makeMockProvider({
          transition: mockTransition,
          getInstance: mockGetInstance,
        }),
      )

      // Start queued -> running
      const started = await transition('run-1', 'start', { startedAt: '2026-01-01T00:00:01Z' })
      expect(started.state).toBe('running')

      // Stale-run reconciliation fails a stuck running instance
      const failed = await transition('run-1', 'fail', { error: 'timed out' })
      expect(failed.state).toBe('failed')

      // Late worker transition after stale-fail throws; fallback to getInstance returns terminal state
      let latest
      try {
        latest = await transition('run-1', 'succeed', { output: { ok: true } })
      } catch (_error) {
        latest = (await getInstance('run-1'))!
      }
      expect(latest.state).toBe('failed')
    })

    it('runs an external action strictly once and recovers cleanly when terminal commit fails once', async () => {
      const instances = new Map<
        string,
        { id: string; workflowId: string; state: string; data: Record<string, unknown> }
      >()
      let terminalCommitAttempts = 0
      const externalSideEffect = vi.fn().mockResolvedValue({ receiptId: 'rcpt-99' })

      setProvider(
        makeMockProvider({
          createWorkflow: vi.fn(async (def) => ({
            id: 'wf-auto',
            ...def,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          })),
          startInstance: vi.fn(async (workflowId, data = {}) => {
            const inst = { id: 'inst-once', workflowId, state: 'queued', data }
            instances.set(inst.id, inst)
            return { ...inst, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
          }),
          transition: vi.fn(async (id, action, data = {}) => {
            const inst = instances.get(id)
            if (!inst) throw new Error('Instance not found')
            if (inst.state === 'queued' && action === 'start') {
              inst.state = 'running'
            } else if (inst.state === 'running' && (action === 'succeed' || action === 'fail')) {
              terminalCommitAttempts += 1
              if (terminalCommitAttempts === 1) {
                throw new Error('transient commit timeout')
              }
              inst.state = action === 'succeed' ? 'succeeded' : 'failed'
            } else {
              throw new Error(`Illegal transition ${action} from ${inst.state}`)
            }
            inst.data = { ...inst.data, ...data }
            return { ...inst, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:05Z' }
          }),
          getInstance: vi.fn(async (id) => {
            const inst = instances.get(id)
            return inst
              ? { ...inst, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:05Z' }
              : null
          }),
        }),
      )

      const wf = await createWorkflow({
        name: 'automation-run',
        initialState: 'queued',
        states: {
          queued: { transitions: { start: { target: 'running' } } },
          running: {
            transitions: {
              succeed: { target: 'succeeded' },
              fail: { target: 'failed' },
            },
          },
          succeeded: { final: true, transitions: {} },
          failed: { final: true, transitions: {} },
        },
      })
      const inst = await startInstance(wf.id, { orderId: 'ord-42' })
      expect(inst.state).toBe('queued')

      await transition(inst.id, 'start')
      const outcome = await externalSideEffect({ orderId: 'ord-42' })
      expect(externalSideEffect).toHaveBeenCalledTimes(1)

      // First terminal commit fails; retry commits the saved outcome without re-running externalSideEffect.
      await expect(transition(inst.id, 'succeed', { outcome })).rejects.toThrow(
        'transient commit timeout',
      )
      const committed = await transition(inst.id, 'succeed', { outcome })
      expect(committed.state).toBe('succeeded')
      expect(committed.data.outcome).toEqual({ receiptId: 'rcpt-99' })
      expect(externalSideEffect).toHaveBeenCalledTimes(1)

      // Subsequent illegal transition from terminal state throws.
      await expect(transition(inst.id, 'fail')).rejects.toThrow(
        'Illegal transition fail from succeeded',
      )
    })
  })
})
