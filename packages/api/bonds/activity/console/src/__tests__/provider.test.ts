import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActivityEvent } from '@molecule/api-activity'

const info = vi.fn()

vi.mock('@molecule/api-logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: (...args: unknown[]) => info(...args),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

import { createConsoleSink, provider } from '../provider.js'

const sampleEvent: ActivityEvent = {
  id: 'event-1',
  type: 'email',
  status: 'captured',
  recipient: 'user@example.com',
  summary: 'Welcome email',
  timestamp: '2026-05-24T00:00:00.000Z',
}

describe('console activity sink', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('exports a default provider', () => {
    expect(typeof provider.record).toBe('function')
  })

  it('logs safe metadata via the logger', async () => {
    const sink = createConsoleSink()
    await sink.record(sampleEvent)

    expect(info).toHaveBeenCalledTimes(1)
    const [message, event] = info.mock.calls[0]
    expect(message).toBe('[activity] email captured')
    expect(event).toEqual({
      id: sampleEvent.id,
      type: sampleEvent.type,
      status: sampleEvent.status,
      timestamp: sampleEvent.timestamp,
    })
  })

  it('continues after a logger failure without exposing the exception', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fallback = vi.spyOn(console, 'info').mockImplementation(() => {})
    info.mockImplementationOnce(() => {
      throw new Error('private logger details')
    })
    try {
      await expect(createConsoleSink().record(sampleEvent)).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith('Activity logger failed.')
      expect(fallback).toHaveBeenCalledWith('[activity] email captured')
    } finally {
      warn.mockRestore()
      fallback.mockRestore()
    }
  })

  it('handles events without recipient or summary', async () => {
    const sink = createConsoleSink()
    await sink.record({
      id: 'event-2',
      type: 'webhook',
      status: 'sent',
      timestamp: '2026-05-24T00:00:00.000Z',
    })

    expect(info).toHaveBeenCalledTimes(1)
    const [message] = info.mock.calls[0]
    expect(message).toContain('webhook')
    expect(message).toContain('sent')
  })
})
