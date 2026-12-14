import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActivityEvent } from '@molecule/api-activity'

const info = vi.fn()
const warn = vi.fn()

vi.mock('@molecule/api-logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: (...args: unknown[]) => info(...args),
    warn: (...args: unknown[]) => warn(...args),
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

  it('includes payload and recipient metadata only when showPayload is enabled', async () => {
    const richEvent: ActivityEvent = {
      ...sampleEvent,
      payload: { token: 'verify-123' },
      result: { accepted: true },
    }
    const sink = createConsoleSink({ showPayload: true })
    await sink.record(richEvent)

    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0][1]).toEqual({
      id: richEvent.id,
      type: richEvent.type,
      status: richEvent.status,
      timestamp: richEvent.timestamp,
      recipient: 'user@example.com',
      summary: 'Welcome email',
      payload: { token: 'verify-123' },
      result: { accepted: true },
    })
  })

  it('appends JSONL events to filePath in non-production with 0600 permissions, auto-creating missing parent directories, and refuses in production', async () => {
    const prevEnv = process.env.NODE_ENV
    const dir = mkdtempSync(join(tmpdir(), 'activity-console-test-'))
    const logFile = join(dir, 'nested', 'logs', 'activity.jsonl')
    try {
      process.env.NODE_ENV = 'development'
      const sink = createConsoleSink({ filePath: logFile })
      await sink.record(sampleEvent)

      const lines = readFileSync(logFile, 'utf8').trim().split('\n')
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0])).toEqual(sampleEvent)
      expect(statSync(logFile).mode & 0o777).toBe(0o600)

      // Passing a directory path as filePath fails cleanly and emits a logger warning.
      const badSink = createConsoleSink({ filePath: dir })
      await expect(badSink.record(sampleEvent)).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith(
        '[activity] failed to write activity capture file',
        expect.objectContaining({ filePath: dir }),
      )

      process.env.NODE_ENV = 'production'
      expect(() => createConsoleSink({ filePath: logFile })).toThrow(/production/i)
    } finally {
      process.env.NODE_ENV = prevEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
