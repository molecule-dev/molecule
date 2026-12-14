/**
 * The framework-free chat session: state snapshots, lifecycle, option updates
 * and injected persistence. The full behavior (streaming, queueing, retries,
 * recovery) is pinned by the binding conformance goldens every framework's
 * `useChat` must match; these tests cover what a binding relies on directly.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createChatSession, resetChatStoresForTests } from '../session.js'
import type { ChatSessionPersistence, CreateChatSessionOptions } from '../session-types.js'
import type { ChatConfig, ChatEventHandler, ChatMessage, ChatProvider } from '../types.js'

/** A provider whose streams the test drives by hand. */
const fakeProvider = (
  history: ChatMessage[][] = [],
): ChatProvider & {
  emit: (event: Parameters<ChatEventHandler>[0]) => void
  finish: () => void
  loads: ChatConfig[]
} => {
  let onEvent: ChatEventHandler | null = null
  let resolveSend: (() => void) | null = null
  const loads: ChatConfig[] = []
  return {
    name: 'fake',
    loads,
    sendMessage: vi.fn((_message: string, _config: ChatConfig, handler: ChatEventHandler) => {
      onEvent = handler
      return new Promise<void>((resolve) => {
        resolveSend = resolve
      })
    }),
    abort: vi.fn(),
    clearHistory: vi.fn(async () => undefined),
    loadHistory: vi.fn(async (config: ChatConfig) => {
      loads.push(config)
      return history.shift() ?? []
    }),
    emit: (event) => onEvent?.(event),
    finish: () => resolveSend?.(),
  }
}

const options = (
  provider: ChatProvider,
  extra: Partial<CreateChatSessionOptions> = {},
): CreateChatSessionOptions => ({
  provider,
  endpoint: '/projects/p1/chat',
  projectId: 'p1',
  ...extra,
})

const message = (id: string, role: ChatMessage['role'], content: string): ChatMessage => ({
  id,
  role,
  content,
  timestamp: 0,
})

/** A persistence that records every write. */
const recordingPersistence = (): ChatSessionPersistence & { items: Map<string, string> } => {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  }
}

beforeEach(() => {
  resetChatStoresForTests()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createChatSession', () => {
  it('starts idle, and returns the same state object until something changes', () => {
    const session = createChatSession(options(fakeProvider(), { loadOnMount: false }))
    const first = session.getState()
    expect(first).toMatchObject({
      messages: [],
      isLoading: false,
      isRemoteStreaming: false,
      error: null,
      mode: 'execute',
      fastMode: false,
      streamingStatus: null,
      retryCountdown: null,
    })
    expect(session.getState()).toBe(first)
    session.controls.setFastMode(true)
    expect(session.getState()).not.toBe(first)
    expect(session.getState().fastMode).toBe(true)
  })

  it('has a constant server state', () => {
    const session = createChatSession(options(fakeProvider()))
    expect(session.getServerState()).toBe(session.getServerState())
    expect(session.getServerState().messages).toEqual([])
  })

  it('loads history on connect and notifies subscribers', async () => {
    const provider = fakeProvider([[message('s1', 'user', 'hello')]])
    const session = createChatSession(options(provider))
    const listener = vi.fn()
    session.subscribe(listener)
    const disconnect = session.connect()
    await vi.waitFor(() => expect(session.getState().messages).toHaveLength(1))
    expect(listener).toHaveBeenCalled()
    expect(provider.loads).toEqual([{ endpoint: '/projects/p1/chat', projectId: 'p1' }])
    disconnect()
  })

  it('does not load history before connect, or when loadOnMount is false', async () => {
    const provider = fakeProvider([[message('s1', 'user', 'hello')]])
    createChatSession(options(provider))
    const quiet = createChatSession(options(provider, { loadOnMount: false }))
    quiet.connect()
    await Promise.resolve()
    expect(provider.loadHistory).not.toHaveBeenCalled()
  })

  it('streams a send into the transcript and keeps control identities', async () => {
    vi.useFakeTimers()
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { loadOnMount: false }))
    const { controls } = session
    session.connect()
    const sending = controls.sendMessage('hi')
    expect(session.getState().isLoading).toBe(true)
    provider.emit({ type: 'message_start', id: 'a1', timestamp: 1 })
    provider.emit({ type: 'text', content: 'Hello' })
    vi.advanceTimersByTime(50)
    provider.emit({ type: 'done' })
    provider.finish()
    await sending
    const { messages, isLoading } = session.getState()
    expect(isLoading).toBe(false)
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'hi'],
      ['assistant', 'Hello'],
    ])
    expect(session.controls).toBe(controls)
  })

  it('climbs the 5XX retry ladder on repeated failures, then surfaces the error', async () => {
    vi.useFakeTimers()
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { loadOnMount: false }))
    session.connect()
    // The server answers every send with a 503 before the turn starts, so each retry re-sends.
    const fail = async (): Promise<void> => {
      provider.emit({ type: 'error', message: 'Service unavailable', status: 503 })
      provider.finish()
      await vi.advanceTimersByTimeAsync(0)
    }
    const sending = session.controls.sendMessage('hi')
    await fail()
    await sending
    const ladder: Array<[number, number]> = []
    for (let i = 0; i < 8; i++) {
      const countdown = session.getState().retryCountdown
      expect(countdown).not.toBeNull()
      ladder.push([countdown!.attempt, countdown!.secondsRemaining])
      expect(session.getState().error).toBeNull()
      await vi.advanceTimersByTimeAsync(countdown!.secondsRemaining * 1000)
      await fail()
    }
    expect(ladder).toEqual([
      [1, 5],
      [2, 10],
      [3, 20],
      [4, 30],
      [5, 30],
      [6, 30],
      [7, 30],
      [8, 30],
    ])
    expect(provider.sendMessage).toHaveBeenCalledTimes(9)
    expect(session.getState().retryCountdown).toBeNull()
    expect(session.getState().error).toBe('Service unavailable')
  })

  it('starts a fresh retry budget when the user sends during a pending retry', async () => {
    vi.useFakeTimers()
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { loadOnMount: false }))
    session.connect()
    const fail = async (): Promise<void> => {
      provider.emit({ type: 'error', message: 'Service unavailable', status: 503 })
      provider.finish()
      await vi.advanceTimersByTimeAsync(0)
    }
    const first = session.controls.sendMessage('hi')
    await fail()
    await first
    await vi.advanceTimersByTimeAsync(5000)
    await fail()
    expect(session.getState().retryCountdown).toEqual({ attempt: 2, secondsRemaining: 10 })
    // A new message abandons the pending retry; its own failure starts the ladder over.
    const second = session.controls.sendMessage('again')
    expect(session.getState().retryCountdown).toBeNull()
    await fail()
    await second
    expect(session.getState().retryCountdown).toEqual({ attempt: 1, secondsRemaining: 5 })
  })

  it('shares one transcript between sessions of the same project', async () => {
    const provider = fakeProvider([[message('s1', 'user', 'hello')]])
    const a = createChatSession(options(provider))
    const b = createChatSession(options(provider, { loadOnMount: false }))
    a.connect()
    await vi.waitFor(() => expect(a.getState().messages).toHaveLength(1))
    expect(b.getState().messages).toBe(a.getState().messages)
  })

  it('moves to another project store on a projectId change, without a load', async () => {
    const provider = fakeProvider([[message('s1', 'user', 'hello')]])
    const session = createChatSession(options(provider, { endpoint: '/chat' }))
    const listener = vi.fn()
    session.subscribe(listener)
    session.connect()
    await vi.waitFor(() => expect(session.getState().messages).toHaveLength(1))
    listener.mockClear()
    session.update(options(provider, { endpoint: '/chat', projectId: 'p2' }))
    expect(session.getState().messages).toEqual([])
    expect(listener).toHaveBeenCalled()
    expect(provider.loadHistory).toHaveBeenCalledTimes(1)
  })

  it('treats an endpoint naming another conversation as a switch and loads it', async () => {
    const provider = fakeProvider([
      [message('s1', 'user', 'first')],
      [message('s2', 'user', 'second')],
    ])
    const session = createChatSession(
      options(provider, { endpoint: '/projects/p1/chat?conversationId=c1' }),
    )
    session.connect()
    await vi.waitFor(() => expect(session.getState().messages[0]?.content).toBe('first'))
    session.update(options(provider, { endpoint: '/projects/p1/chat?conversationId=c2' }))
    // The old transcript is cleared at once, before the new history arrives.
    expect(session.getState().messages).toEqual([])
    await vi.waitFor(() => expect(session.getState().messages[0]?.content).toBe('second'))
  })

  it('does not load on an endpoint change while disconnected', async () => {
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { endpoint: '/chat?conversationId=c1' }))
    session.update(options(provider, { endpoint: '/chat?conversationId=c2' }))
    await Promise.resolve()
    expect(provider.loadHistory).not.toHaveBeenCalled()
  })

  it('stops notifying after unsubscribe', () => {
    const session = createChatSession(options(fakeProvider(), { loadOnMount: false }))
    const listener = vi.fn()
    const unsubscribe = session.subscribe(listener)
    unsubscribe()
    session.controls.setMode('plan')
    expect(listener).not.toHaveBeenCalled()
    expect(session.getState().mode).toBe('plan')
  })

  it('calls the latest callbacks after update', () => {
    const first = vi.fn()
    const latest = vi.fn()
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { onModeChange: first }))
    session.update(options(provider, { onModeChange: latest }))
    session.controls.setMode('plan')
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledWith('plan')
  })

  it('keeps a queued message in the injected persistence', async () => {
    const provider = fakeProvider()
    const persistence = recordingPersistence()
    const session = createChatSession(options(provider, { loadOnMount: false, persistence }))
    session.connect()
    void session.controls.sendMessage('first')
    await session.controls.sendMessage('second')
    expect(persistence.items.get('mol-chat-streaming-p1')).toBe('1')
    const queue = JSON.parse(persistence.items.get('mol-chat-queue-p1') ?? '[]') as {
      message: string
    }[]
    expect(queue.map((entry) => entry.message)).toEqual(['second'])
    expect(session.getState().messages.map((m) => m.queued ?? false)).toEqual([false, true])
  })

  it('works without any storage (the default persistence is absent in this environment)', async () => {
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { loadOnMount: false }))
    session.connect()
    void session.controls.sendMessage('first')
    await expect(session.controls.sendMessage('second')).resolves.toBeUndefined()
    expect(session.getState().messages).toHaveLength(2)
  })

  it('a send before connect still goes out, and a send after disconnect is dropped', async () => {
    const provider = fakeProvider()
    const session = createChatSession(options(provider, { loadOnMount: false }))
    void session.controls.sendMessage('early')
    expect(provider.sendMessage).toHaveBeenCalledTimes(1)
    provider.finish()
    const disconnect = session.connect()
    disconnect()
    await session.controls.sendMessage('late')
    expect(provider.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('hydrates taskList and activePlan from provider.lastMeta and updates live on task_list events', async () => {
    const base = fakeProvider([[message('s1', 'user', 'build it')]])
    const provider = Object.assign(base, {
      lastMeta: {
        taskList: [
          { content: 'Scaffold API', status: 'completed' },
          { content: 'Add tests', status: 'in_progress' },
        ],
        activePlan: '.agents/plans/build-it.md',
      } as Record<string, unknown>,
    })
    const session = createChatSession(options(provider))
    expect(session.getState().taskList).toEqual([])
    expect(session.getState().activePlan).toBeNull()

    session.connect()
    await vi.waitFor(() => expect(session.getState().taskList).toHaveLength(2))
    expect(session.getState().taskList).toEqual([
      { content: 'Scaffold API', status: 'completed' },
      { content: 'Add tests', status: 'in_progress' },
    ])
    expect(session.getState().activePlan).toBe('.agents/plans/build-it.md')

    // Live SSE task_list event updates checklist and activePlan immediately.
    const sending = session.controls.sendMessage('continue')
    provider.emit({
      type: 'task_list',
      todos: [
        { content: 'Scaffold API', status: 'completed' },
        { content: 'Add tests', status: 'completed' },
      ],
      activePlan: '.agents/plans/build-it.md',
    })
    expect(session.getState().taskList).toEqual([
      { content: 'Scaffold API', status: 'completed' },
      { content: 'Add tests', status: 'completed' },
    ])
    provider.emit({ type: 'done' })
    provider.finish()
    await sending

    // Remote pushed task_list event (collaborator / other tab) also updates state.
    session.controls.applyRemoteEvent({
      type: 'task_list',
      todos: [{ content: 'Deploy', status: 'in_progress' }],
      activePlan: '.agents/plans/deploy.md',
    })
    expect(session.getState().taskList).toEqual([{ content: 'Deploy', status: 'in_progress' }])
    expect(session.getState().activePlan).toBe('.agents/plans/deploy.md')

    // clearHistory clears taskList and activePlan.
    await session.controls.clearHistory()
    expect(session.getState().taskList).toEqual([])
    expect(session.getState().activePlan).toBeNull()
  })

  it('clears taskList and activePlan when switching conversations', async () => {
    const base = fakeProvider([[message('s1', 'user', 'first')], [message('s2', 'user', 'second')]])
    const provider = Object.assign(base, {
      lastMeta: {
        taskList: [{ content: 'Step 1', status: 'pending' }],
        activePlan: '.agents/plans/first.md',
      } as Record<string, unknown>,
    })
    const session = createChatSession(
      options(provider, { endpoint: '/projects/p1/chat?conversationId=c1' }),
    )
    session.connect()
    await vi.waitFor(() => expect(session.getState().taskList).toHaveLength(1))

    provider.lastMeta = {}
    session.update(options(provider, { endpoint: '/projects/p1/chat?conversationId=c2' }))
    expect(session.getState().taskList).toEqual([])
    expect(session.getState().activePlan).toBeNull()
    await vi.waitFor(() => expect(session.getState().messages[0]?.content).toBe('second'))
    expect(session.getState().taskList).toEqual([])
    expect(session.getState().activePlan).toBeNull()
  })
})
