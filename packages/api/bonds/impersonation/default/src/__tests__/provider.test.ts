/**
 * Tests for the default impersonation provider: policy, token storage,
 * session lifecycle and options.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  endImpersonation,
  ImpersonationError,
  type ImpersonationErrorCode,
  listActiveImpersonations,
  setProvider,
  startImpersonation,
  verifyImpersonation,
} from '@molecule/api-impersonation'

import { createMemorySessionStore } from '../memory-store.js'
import {
  createProvider,
  DEFAULT_ALLOWED_ACTOR_ROLES,
  DEFAULT_PROTECTED_ROLES,
  DEFAULT_TTL_SECONDS,
  MAX_REASON_LENGTH,
  MAX_TTL_SECONDS,
  provider as defaultProvider,
} from '../provider.js'
import type { ImpersonationSessionRecord, ImpersonationSessionStore } from '../types.js'
import { createClock, startParams } from './helpers.js'

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

/**
 * Asserts a promise rejects with an `ImpersonationError` carrying `code`.
 *
 * @param promise - The call under test.
 * @param code - The expected error code.
 * @returns The error, for further assertions.
 */
const expectRefused = async (
  promise: Promise<unknown>,
  code: ImpersonationErrorCode,
): Promise<ImpersonationError> => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(ImpersonationError)
  expect((error as ImpersonationError).code).toBe(code)
  return error as ImpersonationError
}

const setup = (
  options: Parameters<typeof createProvider>[0] = {},
): {
  provider: ReturnType<typeof createProvider>
  store: ImpersonationSessionStore
  clock: ReturnType<typeof createClock>
} => {
  const clock = createClock()
  const store = createMemorySessionStore()
  const provider = createProvider({ audit: false, store, now: clock.now, ...options })
  return { provider, store, clock }
}

describe('defaults', () => {
  it('match the documented policy', () => {
    expect(DEFAULT_TTL_SECONDS).toBe(1800)
    expect(MAX_TTL_SECONDS).toBe(7200)
    expect(DEFAULT_PROTECTED_ROLES).toEqual(['admin', 'superadmin', 'owner'])
    expect(DEFAULT_ALLOWED_ACTOR_ROLES).toEqual(['admin', 'superadmin', 'owner', 'support'])
    expect(Object.isFrozen(DEFAULT_PROTECTED_ROLES)).toBe(true)
    expect(Object.isFrozen(DEFAULT_ALLOWED_ACTOR_ROLES)).toBe(true)
  })

  it('exports a ready provider named `default`', () => {
    expect(defaultProvider.name).toBe('default')
    expect(createProvider().name).toBe('default')
  })
})

describe('start', () => {
  it('starts a 30-minute session and returns its token once', async () => {
    const { provider, clock } = setup()

    const { session, token } = await provider.start(
      startParams({ reason: '  Ticket #4821: checkout fails  ' }),
    )

    expect(session).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      actorId: 'admin-1',
      targetUserId: 'user-7',
      reason: 'Ticket #4821: checkout fails',
      startedAt: '2026-12-17T10:00:00.000Z',
      expiresAt: new Date(clock.ms() + 30 * 60 * 1000).toISOString(),
      endedAt: null,
      endedBy: null,
      active: true,
    })
    expect(token.startsWith(`${session.id}.`)).toBe(true)
    expect(JSON.stringify(session)).not.toContain(token.split('.')[1])
  })

  it('stores the token only as its SHA-256 hash', async () => {
    const { provider, store } = setup()

    const { session, token } = await provider.start(
      startParams({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' }),
    )
    const stored = await store.findById(session.id)
    const secret = token.split('.')[1] ?? ''

    expect(stored?.tokenHash).toBe(sha256Hex(token))
    expect(stored?.ipAddress).toBe('203.0.113.9')
    expect(stored?.userAgent).toBe('Mozilla/5.0')
    const serialized = JSON.stringify(stored)
    expect(serialized).not.toContain(token)
    expect(serialized).not.toContain(secret)
  })

  it('cuts overlong request metadata and drops blank values', async () => {
    const { provider, store } = setup()

    const { session } = await provider.start(
      startParams({ ipAddress: '   ', userAgent: `${'u'.repeat(511)}\u{1F600}tail` }),
    )
    const stored = await store.findById(session.id)

    expect(stored?.ipAddress).toBeNull()
    expect(stored?.userAgent).toBe('u'.repeat(511))
  })

  it.each([
    ['an empty reason', ''],
    ['a whitespace-only reason', ' \n\t  '],
    ['a missing reason', undefined],
    ['a non-string reason', 42],
  ])('refuses %s', async (_label, reason) => {
    const { provider, store } = setup()

    const error = await expectRefused(
      provider.start(startParams({ reason: reason as string })),
      'reason_required',
    )

    expect(error.httpStatus).toBe(400)
    await expect(store.listOpen()).resolves.toEqual([])
  })

  it('accepts a reason of the maximum length and refuses a longer one', async () => {
    const { provider } = setup()

    await expect(
      provider.start(startParams({ reason: 'r'.repeat(MAX_REASON_LENGTH) })),
    ).resolves.toBeDefined()
    await expectRefused(
      provider.start(startParams({ reason: 'r'.repeat(MAX_REASON_LENGTH + 1) })),
      'reason_too_long',
    )
  })

  it('refuses self-impersonation', async () => {
    const { provider, store } = setup()

    const error = await expectRefused(
      provider.start(startParams({ targetUserId: 'admin-1' })),
      'self_impersonation',
    )

    expect(error.httpStatus).toBe(403)
    await expect(store.listOpen()).resolves.toEqual([])
  })

  it('refuses to start from inside another impersonation session', async () => {
    const { provider } = setup()

    await expectRefused(
      provider.start(startParams({ currentImpersonationSessionId: 'any-session' })),
      'nested_impersonation',
    )
  })

  it('treats an empty currentImpersonationSessionId as none', async () => {
    const { provider } = setup()

    await expect(
      provider.start(startParams({ currentImpersonationSessionId: '' })),
    ).resolves.toBeDefined()
  })

  it('refuses a non-string currentImpersonationSessionId', async () => {
    const { provider } = setup()

    await expectRefused(
      provider.start(startParams({ currentImpersonationSessionId: 7 as unknown as string })),
      'invalid_request',
    )
  })

  it('refuses an actor who is being impersonated right now, even without the session id', async () => {
    const { provider, clock } = setup()
    const outer = await provider.start(
      startParams({ targetUserId: 'agent-2', targetRoles: ['support'] }),
    )
    const nested = startParams({ actorId: 'agent-2', actorRoles: ['support'] })

    await expectRefused(provider.start(nested), 'nested_impersonation')

    await provider.end(outer.session.id, 'admin-1')
    await expect(provider.start(nested)).resolves.toBeDefined()

    await provider.start(startParams({ targetUserId: 'agent-3', targetRoles: ['support'] }))
    clock.advance(DEFAULT_TTL_SECONDS)
    await expect(
      provider.start(startParams({ actorId: 'agent-3', actorRoles: ['support'] })),
    ).resolves.toBeDefined()
  })

  it.each([['admin'], ['superadmin'], ['owner'], ['Admin'], ['  OWNER ']])(
    'refuses a target with the protected role %j',
    async (role) => {
      const { provider } = setup()

      const error = await expectRefused(
        provider.start(startParams({ targetRoles: ['member', role] })),
        'protected_target',
      )

      expect(error.httpStatus).toBe(403)
    },
  )

  it('uses configured protected roles instead of the defaults', async () => {
    const { provider } = setup({ protectedRoles: ['Staff'] })

    await expectRefused(provider.start(startParams({ targetRoles: ['staff'] })), 'protected_target')
    await expect(provider.start(startParams({ targetRoles: ['admin'] }))).resolves.toBeDefined()
  })

  it('needs no target roles when protectedRoles is empty', async () => {
    const { provider } = setup({ protectedRoles: [] })

    await expect(provider.start(startParams({ targetRoles: undefined }))).resolves.toBeDefined()
  })

  it.each([[['member']], [[]], [['']]])('refuses an actor with roles %j', async (roles) => {
    const { provider } = setup()

    await expectRefused(provider.start(startParams({ actorRoles: roles })), 'actor_not_allowed')
  })

  it('accepts every default actor role, case-insensitively', async () => {
    const { provider } = setup()

    const roles = ['admin', 'SuperAdmin', 'owner', ' Support ']
    for (const [index, role] of roles.entries()) {
      await expect(
        provider.start(startParams({ actorRoles: [role], targetUserId: `user-${index}` })),
      ).resolves.toBeDefined()
    }
  })

  it('uses configured actor roles, and needs none when the list is empty', async () => {
    const custom = setup({ allowedActorRoles: ['helpdesk'] })
    await expectRefused(custom.provider.start(startParams()), 'actor_not_allowed')
    await expect(
      custom.provider.start(startParams({ actorRoles: ['HelpDesk'] })),
    ).resolves.toBeDefined()

    const open = setup({ allowedActorRoles: [] })
    await expect(open.provider.start(startParams({ actorRoles: undefined }))).resolves.toBeDefined()
  })

  it.each<[string, Partial<Parameters<typeof startParams>[0]>]>([
    ['missing actorRoles', { actorRoles: undefined }],
    ['missing targetRoles', { targetRoles: undefined }],
    ['a non-array targetRoles', { targetRoles: 'member' as unknown as string[] }],
    ['a non-string role', { actorRoles: [7] as unknown as string[] }],
  ])('refuses %s as a server bug (roles_required, 500)', async (_label, overrides) => {
    const { provider } = setup()

    const error = await expectRefused(provider.start(startParams(overrides)), 'roles_required')

    expect(error.httpStatus).toBe(500)
    expect(error.message).toMatch(/user store on the server/)
  })

  it.each<[string, Partial<Parameters<typeof startParams>[0]>]>([
    ['an empty actorId', { actorId: '' }],
    ['a padded actorId', { actorId: ' admin-1' }],
    ['a non-string targetUserId', { targetUserId: 7 as unknown as string }],
    ['an overlong targetUserId', { targetUserId: 'u'.repeat(257) }],
  ])('refuses %s', async (_label, overrides) => {
    const { provider } = setup()

    await expectRefused(provider.start(startParams(overrides)), 'invalid_request')
  })

  it('refuses a missing params object', async () => {
    const { provider } = setup()

    await expectRefused(
      provider.start(null as unknown as Parameters<typeof provider.start>[0]),
      'invalid_request',
    )
  })

  it('honours a requested TTL up to the 2-hour ceiling', async () => {
    const { provider, clock } = setup()

    const short = await provider.start(startParams({ ttlSeconds: 60 }))
    const longest = await provider.start(startParams({ ttlSeconds: 7200, targetUserId: 'user-8' }))

    expect(Date.parse(short.session.expiresAt) - clock.ms()).toBe(60_000)
    expect(Date.parse(longest.session.expiresAt) - clock.ms()).toBe(7_200_000)
  })

  it.each([[7201], [0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], ['60']])(
    'refuses ttlSeconds %j',
    async (ttlSeconds) => {
      const { provider } = setup()

      await expectRefused(
        provider.start(startParams({ ttlSeconds: ttlSeconds as number })),
        'invalid_ttl',
      )
    },
  )

  it('refuses a TTL above a lowered maxTtlSeconds and defaults to that maximum', async () => {
    const { provider, clock } = setup({ maxTtlSeconds: 600 })

    await expectRefused(provider.start(startParams({ ttlSeconds: 601 })), 'invalid_ttl')
    const { session } = await provider.start(startParams())
    expect(Date.parse(session.expiresAt) - clock.ms()).toBe(600_000)
  })

  it('throws ImpersonationError from the core package', async () => {
    const { provider } = setup()

    const error = await expectRefused(
      provider.start(startParams({ targetUserId: 'admin-1' })),
      'self_impersonation',
    )

    expect(error.name).toBe('ImpersonationError')
  })
})

describe('verify', () => {
  it('returns the active session for its token', async () => {
    const { provider } = setup()
    const { session, token } = await provider.start(startParams())

    await expect(provider.verify(token)).resolves.toEqual(session)
  })

  it('returns null for a tampered, foreign or malformed token', async () => {
    const { provider } = setup()
    const first = await provider.start(startParams())
    const second = await provider.start(startParams({ targetUserId: 'user-8' }))
    const firstSecret = first.token.split('.')[1] ?? ''
    const flipped = `${first.token.slice(0, -1)}${first.token.endsWith('A') ? 'B' : 'A'}`

    await expect(provider.verify(flipped)).resolves.toBeNull()
    await expect(provider.verify(`${second.session.id}.${firstSecret}`)).resolves.toBeNull()
    await expect(provider.verify(first.session.id)).resolves.toBeNull()
    await expect(provider.verify('')).resolves.toBeNull()
    await expect(provider.verify(42 as unknown as string)).resolves.toBeNull()
  })

  it('returns null for a well-formed token of an unknown session', async () => {
    const { provider } = setup()
    const { token } = await setup().provider.start(startParams())

    await expect(provider.verify(token)).resolves.toBeNull()
  })

  it('returns null once the session has ended', async () => {
    const { provider } = setup()
    const { session, token } = await provider.start(startParams())
    await provider.end(session.id, 'admin-1')

    await expect(provider.verify(token)).resolves.toBeNull()
  })

  it('stops accepting the token at the moment it expires', async () => {
    const { provider, clock, store } = setup()
    const { session, token } = await provider.start(startParams({ ttlSeconds: 60 }))

    clock.advance(59.999)
    await expect(provider.verify(token)).resolves.toEqual(session)

    clock.advance(0.001)
    await expect(provider.verify(token)).resolves.toBeNull()
    await expect(store.listOpen()).resolves.toEqual([])
  })

  it('treats an unreadable stored expiry as expired', async () => {
    const clock = createClock()
    const inner = createMemorySessionStore()
    const store: ImpersonationSessionStore = {
      ...inner,
      findById: async (id) => {
        const record = await inner.findById(id)
        return record ? { ...record, expiresAt: 'not-a-date' } : null
      },
    }
    const provider = createProvider({ audit: false, store, now: clock.now })
    const { token } = await provider.start(startParams())

    await expect(provider.verify(token)).resolves.toBeNull()
  })
})

describe('end', () => {
  it('ends the session once and records who ended it', async () => {
    const { provider, clock } = setup()
    const { session } = await provider.start(startParams())
    clock.advance(120)

    const ended = await provider.end(session.id, 'admin-9')

    expect(ended).toEqual({
      ...session,
      endedAt: '2026-12-17T10:02:00.000Z',
      endedBy: 'admin-9',
      active: false,
    })
    await expect(provider.end(session.id, 'admin-9')).resolves.toBeNull()
  })

  it('records no endedBy when none is given', async () => {
    const { provider } = setup()
    const { session } = await provider.start(startParams())

    await expect(provider.end(session.id)).resolves.toMatchObject({ endedBy: null, active: false })
  })

  it('returns null for unknown or malformed session ids', async () => {
    const { provider } = setup()

    await expect(provider.end('00000000-0000-4000-8000-000000000000')).resolves.toBeNull()
    await expect(provider.end('nope')).resolves.toBeNull()
    await expect(provider.end(7 as unknown as string)).resolves.toBeNull()
  })

  it('refuses an invalid endedBy', async () => {
    const { provider } = setup()
    const { session } = await provider.start(startParams())

    await expectRefused(provider.end(session.id, ''), 'invalid_request')
    await expectRefused(provider.end(session.id, ' admin-1 '), 'invalid_request')
    await expect(provider.listActive()).resolves.toHaveLength(1)
  })

  it('closes an already expired session as expired at its expiry time', async () => {
    const { provider, clock } = setup()
    const { session } = await provider.start(startParams({ ttlSeconds: 60 }))
    clock.advance(600)

    await expect(provider.end(session.id, 'admin-1')).resolves.toEqual({
      ...session,
      endedAt: session.expiresAt,
      endedBy: null,
      active: false,
    })
  })

  it('ends a session only once under concurrent calls', async () => {
    const { provider } = setup()
    const { session } = await provider.start(startParams())

    const results = await Promise.all([
      provider.end(session.id, 'admin-1'),
      provider.end(session.id, 'admin-1'),
      provider.end(session.id, 'admin-1'),
    ])

    expect(results.filter((result) => result !== null)).toHaveLength(1)
  })
})

describe('listActive', () => {
  it('lists active sessions oldest first, optionally for one actor', async () => {
    const { provider, clock } = setup()
    const a = await provider.start(startParams())
    clock.advance(1)
    const b = await provider.start(
      startParams({ actorId: 'agent-2', actorRoles: ['support'], targetUserId: 'user-8' }),
    )
    clock.advance(1)
    const c = await provider.start(startParams({ targetUserId: 'user-9' }))

    await expect(provider.listActive()).resolves.toEqual([a.session, b.session, c.session])
    await expect(provider.listActive('admin-1')).resolves.toEqual([a.session, c.session])
    await expect(provider.listActive('nobody')).resolves.toEqual([])
  })

  it('leaves out ended and expired sessions, closing the expired ones', async () => {
    const { provider, clock, store } = setup()
    const ended = await provider.start(startParams())
    const short = await provider.start(startParams({ targetUserId: 'user-8', ttlSeconds: 60 }))
    const long = await provider.start(startParams({ targetUserId: 'user-9', ttlSeconds: 3600 }))
    await provider.end(ended.session.id)
    clock.advance(61)

    await expect(provider.listActive()).resolves.toEqual([long.session])
    await expect(store.findById(short.session.id)).resolves.toBeNull()
  })

  it('ignores records a custom store returns for the wrong actor or already ended', async () => {
    const clock = createClock()
    const inner = createMemorySessionStore()
    const leaky: ImpersonationSessionStore = {
      ...inner,
      listOpen: async () => {
        const all = await inner.listOpen()
        const endedCopy: ImpersonationSessionRecord[] = all.map((record) => ({
          ...record,
          id: '00000000-0000-4000-8000-00000000000f',
          endedAt: record.startedAt,
        }))
        return [...all, ...endedCopy]
      },
    }
    const provider = createProvider({ audit: false, store: leaky, now: clock.now })
    const mine = await provider.start(startParams())
    await provider.start(
      startParams({ actorId: 'agent-2', actorRoles: ['support'], targetUserId: 'user-8' }),
    )

    await expect(provider.listActive('admin-1')).resolves.toEqual([mine.session])
  })

  it('refuses an invalid actor filter', async () => {
    const { provider } = setup()

    await expectRefused(provider.listActive(''), 'invalid_request')
  })
})

describe('expired-session sweep', () => {
  it('closes expired sessions on the next start, so the memory store does not grow', async () => {
    const { provider, clock, store } = setup()
    for (let i = 0; i < 5; i += 1) {
      await provider.start(startParams({ targetUserId: `user-${i}`, ttlSeconds: 60 }))
    }
    clock.advance(61)

    await provider.start(startParams({ targetUserId: 'user-new' }))

    await expect(store.listOpen()).resolves.toHaveLength(1)
  })
})

describe('options', () => {
  it.each<[string, Parameters<typeof createProvider>[0], RegExp]>([
    ['maxTtlSeconds above 2 hours', { maxTtlSeconds: 7201 }, /maxTtlSeconds/],
    ['maxTtlSeconds of zero', { maxTtlSeconds: 0 }, /maxTtlSeconds/],
    ['a fractional maxTtlSeconds', { maxTtlSeconds: 90.5 }, /maxTtlSeconds/],
    [
      'defaultTtlSeconds above maxTtlSeconds',
      { maxTtlSeconds: 600, defaultTtlSeconds: 601 },
      /defaultTtlSeconds/,
    ],
    ['defaultTtlSeconds above 2 hours', { defaultTtlSeconds: 7201 }, /defaultTtlSeconds/],
    [
      'a store missing methods',
      { store: { insert: async () => undefined } as unknown as ImpersonationSessionStore },
      /store/,
    ],
    ['a non-function audit', { audit: 'yes' as unknown as false }, /audit/],
    ['requireAudit with audit: false', { requireAudit: true, audit: false }, /requireAudit/],
    ['a non-boolean requireAudit', { requireAudit: 'yes' as unknown as boolean }, /requireAudit/],
    ['a non-function clock', { now: 5 as unknown as () => Date }, /now/],
    [
      'non-array protectedRoles',
      { protectedRoles: 'admin' as unknown as string[] },
      /protectedRoles/,
    ],
    [
      'non-string allowedActorRoles',
      { allowedActorRoles: [1] as unknown as string[] },
      /allowedActorRoles/,
    ],
    ['non-object options', 'fast' as unknown as Parameters<typeof createProvider>[0], /options/],
  ])('refuses %s', (_label, options, message) => {
    expect(() => createProvider(options)).toThrow(message)
  })

  it('fails start when the clock returns an invalid date', async () => {
    const provider = createProvider({ audit: false, now: () => new Date(Number.NaN) })

    await expect(provider.start(startParams())).rejects.toThrow(/invalid date/)
  })
})

describe('with @molecule/api-impersonation', () => {
  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('runs the whole lifecycle through the core convenience functions', async () => {
    const { provider } = setup()
    setProvider(provider)

    const { session, token } = await startImpersonation(startParams())
    await expect(verifyImpersonation(token)).resolves.toEqual(session)
    await expect(listActiveImpersonations('admin-1')).resolves.toEqual([session])
    await expect(endImpersonation(session.id, 'admin-1')).resolves.toMatchObject({ active: false })
    await expect(verifyImpersonation(token)).resolves.toBeNull()
    await expect(listActiveImpersonations()).resolves.toEqual([])
  })

  it('bonds the default provider export', async () => {
    setProvider(defaultProvider)

    const { session, token } = await startImpersonation(
      startParams({ actorId: 'default-admin', targetUserId: 'default-user' }),
    )
    await expect(verifyImpersonation(token)).resolves.toEqual(session)
    await endImpersonation(session.id)
  })
})
