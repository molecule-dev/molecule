/**
 * Tests for impersonation audit records: the explicit sink, the bonded
 * `@molecule/api-audit` provider, and failure handling.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuditEntry, AuditProvider } from '@molecule/api-audit'
import { setProvider as setAuditProvider } from '@molecule/api-audit'
import { bond, unbond } from '@molecule/api-bond'
import { ImpersonationError } from '@molecule/api-impersonation'

import { createMemorySessionStore } from '../memory-store.js'
import { createProvider } from '../provider.js'
import type { ImpersonationAuditEntry, ImpersonationSessionStore } from '../types.js'
import { createAuditRecorder, createClock, startParams } from './helpers.js'

const createAuditProvider = (): AuditProvider & { entries: AuditEntry[] } => {
  const entries: AuditEntry[] = []
  return {
    entries,
    log: vi.fn(async (entry: AuditEntry) => {
      entries.push(entry)
    }),
    query: vi.fn(async () => ({ data: [], total: 0, page: 1, perPage: 20, totalPages: 0 })),
    export: vi.fn(async () => Buffer.from('')),
  }
}

const createLogger = (): Record<
  'trace' | 'debug' | 'info' | 'warn' | 'error',
  ReturnType<typeof vi.fn>
> => ({
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
})

describe('audit entries sent to an audit function', () => {
  it('records a start with the actor, target, reason and request metadata', async () => {
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink, now: createClock().now })

    const { session, token } = await provider.start(
      startParams({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' }),
    )

    expect(entries).toEqual([
      {
        actor: 'admin-1',
        action: 'impersonation.start',
        resource: 'user',
        resourceId: 'user-7',
        details: {
          sessionId: session.id,
          actorId: 'admin-1',
          targetUserId: 'user-7',
          reason: 'Ticket #4821: checkout fails',
          startedAt: session.startedAt,
          expiresAt: session.expiresAt,
        },
        ip: '203.0.113.9',
        userAgent: 'Mozilla/5.0',
      },
    ])
    expect(JSON.stringify(entries)).not.toContain(token.split('.')[1])
  })

  it('omits ip and userAgent when they are unknown', async () => {
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink })

    await provider.start(startParams())

    expect(entries[0]).not.toHaveProperty('ip')
    expect(entries[0]).not.toHaveProperty('userAgent')
  })

  it('records an end against whoever ended it', async () => {
    const { entries, sink } = createAuditRecorder()
    const clock = createClock()
    const provider = createProvider({ audit: sink, now: clock.now })
    const { session } = await provider.start(startParams())
    clock.advance(300)

    await provider.end(session.id, 'admin-9')
    await provider.end(session.id, 'admin-9')

    expect(entries.map((entry) => entry.action)).toEqual([
      'impersonation.start',
      'impersonation.end',
    ])
    expect(entries[1]).toEqual({
      actor: 'admin-9',
      action: 'impersonation.end',
      resource: 'user',
      resourceId: 'user-7',
      details: {
        sessionId: session.id,
        actorId: 'admin-1',
        targetUserId: 'user-7',
        reason: 'Ticket #4821: checkout fails',
        startedAt: session.startedAt,
        expiresAt: session.expiresAt,
        endedAt: '2026-12-17T10:05:00.000Z',
        endedBy: 'admin-9',
      },
    })
  })

  it('records an end against the actor when nobody is named', async () => {
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink })
    const { session } = await provider.start(startParams())

    await provider.end(session.id)

    expect(entries[1]).toMatchObject({ actor: 'admin-1', details: { endedBy: null } })
  })

  it('records an expiry once, the first time the expired session is touched', async () => {
    const { entries, sink } = createAuditRecorder()
    const clock = createClock()
    const provider = createProvider({ audit: sink, now: clock.now })
    const { session, token } = await provider.start(startParams({ ttlSeconds: 60 }))
    clock.advance(120)

    await expect(provider.verify(token)).resolves.toBeNull()
    await expect(provider.verify(token)).resolves.toBeNull()
    await expect(provider.end(session.id)).resolves.toBeNull()
    await provider.listActive()

    expect(entries.map((entry) => entry.action)).toEqual([
      'impersonation.start',
      'impersonation.expire',
    ])
    expect(entries[1]).toMatchObject({
      actor: 'admin-1',
      resourceId: 'user-7',
      details: { sessionId: session.id, endedAt: session.expiresAt },
    })
  })

  it.each<[string, Parameters<typeof startParams>[0], string]>([
    ['self-impersonation', { targetUserId: 'admin-1' }, 'self_impersonation'],
    ['nesting', { currentImpersonationSessionId: 'outer' }, 'nested_impersonation'],
    ['a disallowed actor', { actorRoles: ['member'] }, 'actor_not_allowed'],
    ['a protected target', { targetRoles: ['owner'] }, 'protected_target'],
  ])('records a denied attempt for %s', async (_label, overrides, code) => {
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink })

    await expect(
      provider.start(startParams({ ...overrides, ipAddress: '198.51.100.4' })),
    ).rejects.toThrow(ImpersonationError)

    expect(entries).toEqual([
      {
        actor: 'admin-1',
        action: 'impersonation.deny',
        resource: 'user',
        resourceId: overrides?.targetUserId ?? 'user-7',
        details: {
          actorId: 'admin-1',
          targetUserId: overrides?.targetUserId ?? 'user-7',
          reason: 'Ticket #4821: checkout fails',
          code,
        },
        ip: '198.51.100.4',
      },
    ])
  })

  it('records a denial when the actor is being impersonated right now', async () => {
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink })
    await provider.start(startParams({ targetUserId: 'agent-2', targetRoles: ['support'] }))

    await expect(
      provider.start(startParams({ actorId: 'agent-2', actorRoles: ['support'] })),
    ).rejects.toThrow(ImpersonationError)

    expect(entries.at(-1)).toMatchObject({
      actor: 'agent-2',
      action: 'impersonation.deny',
      details: { code: 'nested_impersonation' },
    })
  })

  it.each<[string, Parameters<typeof startParams>[0]]>([
    ['a missing reason', { reason: ' ' }],
    ['a bad TTL', { ttlSeconds: 99_999 }],
    ['missing roles', { targetRoles: undefined }],
    ['a malformed id', { actorId: '' }],
  ])(
    'records nothing for %s (a malformed request, not a policy denial)',
    async (_label, overrides) => {
      const { entries, sink } = createAuditRecorder()
      const provider = createProvider({ audit: sink })

      await expect(provider.start(startParams(overrides))).rejects.toThrow(ImpersonationError)

      expect(entries).toEqual([])
    },
  )
})

describe('audit entries sent to the bonded @molecule/api-audit provider', () => {
  let audit: ReturnType<typeof createAuditProvider>

  beforeEach(() => {
    audit = createAuditProvider()
  })

  afterEach(() => {
    unbond('audit')
  })

  it('logs start and end through the bonded provider as AuditEntry values', async () => {
    setAuditProvider(audit)
    const provider = createProvider()

    const { session } = await provider.start(startParams())
    await provider.end(session.id, 'admin-1')

    expect(audit.entries.map((entry) => entry.action)).toEqual([
      'impersonation.start',
      'impersonation.end',
    ])
    expect(audit.entries[0]).toMatchObject({
      actor: 'admin-1',
      resource: 'user',
      resourceId: 'user-7',
      details: { sessionId: session.id },
    })
  })

  it('produces entries the AuditEntry type accepts unchanged', () => {
    // Compile-time check: fails type-checking if the two shapes drift apart.
    const toAuditEntry = (entry: ImpersonationAuditEntry): AuditEntry => entry

    expect(toAuditEntry).toBeTypeOf('function')
  })

  it('looks the provider up on each call, so bonding it later still works', async () => {
    const provider = createProvider()
    await provider.start(startParams())
    expect(audit.entries).toEqual([])

    setAuditProvider(audit)
    await provider.start(startParams({ targetUserId: 'user-8' }))

    expect(audit.entries).toHaveLength(1)
  })

  it('prefers an explicit audit function over the bonded provider', async () => {
    setAuditProvider(audit)
    const { entries, sink } = createAuditRecorder()
    const provider = createProvider({ audit: sink })

    await provider.start(startParams())

    expect(entries).toHaveLength(1)
    expect(audit.entries).toEqual([])
  })

  it('records nothing with audit: false, even when a provider is bonded', async () => {
    setAuditProvider(audit)
    const provider = createProvider({ audit: false })

    const { session } = await provider.start(startParams())
    await provider.end(session.id)

    expect(audit.log).not.toHaveBeenCalled()
  })

  it('ignores a bonded value that has no log function', async () => {
    bond('audit', { notLog: true })
    const provider = createProvider()

    await expect(provider.start(startParams())).resolves.toBeDefined()
  })
})

describe('audit failures', () => {
  let logger: ReturnType<typeof createLogger>

  beforeEach(() => {
    logger = createLogger()
    bond('logger', logger)
  })

  afterEach(() => {
    unbond('logger')
    unbond('audit')
  })

  it.each([
    ['rejects', async (): Promise<void> => Promise.reject(new Error('audit store down'))],
    [
      'throws',
      (): void => {
        throw new Error('audit store down')
      },
    ],
  ])(
    'refuses to start when the start entry %s, and leaves no session behind',
    async (_label, failing) => {
      const store = createMemorySessionStore()
      const provider = createProvider({ audit: failing, store })

      const error = await provider.start(startParams()).then(
        () => undefined,
        (thrown: unknown) => thrown,
      )

      expect(error).toBeInstanceOf(ImpersonationError)
      expect((error as ImpersonationError).code).toBe('audit_unavailable')
      expect((error as ImpersonationError).httpStatus).toBe(503)
      expect((error as ImpersonationError).cause).toEqual(new Error('audit store down'))
      await expect(store.listOpen()).resolves.toEqual([])
      await expect(provider.listActive()).resolves.toEqual([])
    },
  )

  it('still refuses, and logs, when closing the unrecorded session fails too', async () => {
    const inner = createMemorySessionStore()
    const store: ImpersonationSessionStore = {
      ...inner,
      markEnded: async () => Promise.reject(new Error('db down')),
    }
    const provider = createProvider({
      audit: async () => Promise.reject(new Error('audit down')),
      store,
    })

    await expect(provider.start(startParams())).rejects.toMatchObject({
      code: 'audit_unavailable',
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/Could not close session .* after its audit entry failed/),
      new Error('db down'),
    )
  })

  it('refuses to start with requireAudit when nothing records entries', async () => {
    const store = createMemorySessionStore()
    const provider = createProvider({ requireAudit: true, store })

    await expect(provider.start(startParams())).rejects.toMatchObject({
      code: 'audit_unavailable',
    })
    await expect(store.listOpen()).resolves.toEqual([])

    setAuditProvider(createAuditProvider())
    await expect(provider.start(startParams())).resolves.toBeDefined()
  })

  it('still ends the session when the end entry fails, and logs without the token', async () => {
    let fail = false
    const provider = createProvider({
      audit: async () => {
        if (fail) throw new Error('audit store down')
      },
    })
    const { session, token } = await provider.start(startParams())
    fail = true

    await expect(provider.end(session.id, 'admin-1')).resolves.toMatchObject({ active: false })
    await expect(provider.verify(token)).resolves.toBeNull()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      `[@molecule/api-impersonation-default] Could not record the impersonation.end audit entry for session ${session.id}.`,
      new Error('audit store down'),
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(token.split('.')[1])
  })

  it('still throws the policy error when the denial entry fails', async () => {
    const provider = createProvider({
      audit: async () => Promise.reject(new Error('audit store down')),
    })

    await expect(provider.start(startParams({ targetRoles: ['admin'] }))).rejects.toMatchObject({
      code: 'protected_target',
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('impersonation.deny audit entry for session (none)'),
      new Error('audit store down'),
    )
  })
})
