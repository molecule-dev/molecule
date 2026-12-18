/**
 * Unit tests for security hardening utilities:
 * - `userLock.ts` (in-process mutex + transaction/PostgreSQL advisory lock)
 * - `secretCrypto.ts` (transparent AES/bond encryption at rest for 2FA secrets)
 * - `recoveryCodes.ts` (unambiguous code generation, constant-time single-use matching, missing-column fallback)
 * - `securityLimits.ts` (sliding-window limiter with bonded provider delegation and in-memory fallback)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGet,
  mockGetLogger,
  mockHasPool,
  mockGetPool,
  mockWithTransaction,
  mockGetActiveTransaction,
} = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockGetLogger: vi.fn(() => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  })),
  mockHasPool: vi.fn(() => false),
  mockGetPool: vi.fn(),
  mockWithTransaction: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
  mockGetActiveTransaction: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGet,
  getLogger: mockGetLogger,
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPool: mockHasPool,
  getPool: mockGetPool,
  withTransaction: mockWithTransaction,
  getActiveTransaction: mockGetActiveTransaction,
}))

import {
  configureUserResource,
  DEFAULT_RECOVERY_CODE_LENGTH,
  resetUserResourceHooks,
} from '../../hooks.js'
import {
  generateRecoveryCodes,
  isMissingRecoveryCodesColumnError,
  matchAndRemoveRecoveryCode,
  normalizeRecoveryCode,
  parseStoredRecoveryCodes,
  writeSecretsWithRecoveryFallback,
} from '../recoveryCodes.js'
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
  TWO_FACTOR_SECRET_ENC_PREFIX,
} from '../secretCrypto.js'
import {
  checkSecurityLimit,
  consumeSecurityLimit,
  refundSecurityLimit,
  resetSecurityLimit,
  resetSecurityLimitsForTests,
} from '../securityLimits.js'
import { withUserLock, withUserTransactionLock } from '../userLock.js'

const savedRecoverySecret = process.env.TWO_FACTOR_RECOVERY_SECRET
const savedJwtSecret = process.env.JWT_SECRET

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.TWO_FACTOR_RECOVERY_SECRET
  delete process.env.JWT_SECRET
  resetUserResourceHooks()
  mockHasPool.mockReturnValue(false)
  mockGetActiveTransaction.mockReturnValue(undefined)
  mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => fn())
  resetSecurityLimitsForTests()
})

afterEach(() => {
  if (savedRecoverySecret === undefined) delete process.env.TWO_FACTOR_RECOVERY_SECRET
  else process.env.TWO_FACTOR_RECOVERY_SECRET = savedRecoverySecret
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = savedJwtSecret
  resetUserResourceHooks()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** Wires `mockWithTransaction` and `mockGetActiveTransaction` with realistic active-tx scoping. */
function wireTransactionalPoolMock(
  pool: { transaction: ReturnType<typeof vi.fn> },
  txQuery: ReturnType<typeof vi.fn>,
): void {
  let activeTx: { query: typeof txQuery } | undefined
  mockHasPool.mockReturnValue(true)
  mockGetPool.mockReturnValue(pool)
  mockGetActiveTransaction.mockImplementation(() => activeTx)
  mockWithTransaction.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> => {
    activeTx = { query: txQuery }
    try {
      return await fn()
    } finally {
      activeTx = undefined
    }
  })
}

describe('userLock', () => {
  it('serializes concurrent operations for the same userId while allowing different users in parallel', async () => {
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const p1 = withUserLock('user-a', async () => {
      events.push('a1:start')
      await firstGate
      events.push('a1:end')
      return 'r1'
    })

    const p2 = withUserLock('user-a', async () => {
      events.push('a2:start')
      events.push('a2:end')
      return 'r2'
    })

    const pOther = withUserLock('user-b', async () => {
      events.push('b1:run')
      return 'rb'
    })

    await pOther
    // user-b completed while user-a's first call still held its lock; a2 has NOT started yet.
    expect(events).toEqual(['a1:start', 'b1:run'])

    releaseFirst()
    expect(await Promise.all([p1, p2])).toEqual(['r1', 'r2'])
    expect(events).toEqual(['a1:start', 'b1:run', 'a1:end', 'a2:start', 'a2:end'])
  })

  it('releases the lock when an operation throws and allows nested re-entrant calls without deadlocking', async () => {
    await expect(
      withUserLock('user-err', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')

    const nested = await withUserLock('user-err', async () => {
      return withUserLock('user-err', async () => 'ok-nested')
    })
    expect(nested).toBe('ok-nested')
  })

  it('runs cleanly inside in-process mutex when no database pool is bonded', async () => {
    mockHasPool.mockReturnValue(false)
    const value = await withUserTransactionLock('u-nopool', async () => 'done')
    expect(value).toBe('done')
    expect(mockWithTransaction).not.toHaveBeenCalled()
  })

  it('acquires a PostgreSQL transaction-scoped advisory lock inside a savepoint when a tx pool is bonded', async () => {
    const txQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const pgPool = { transaction: vi.fn() }
    wireTransactionalPoolMock(pgPool, txQuery)

    const out = await withUserTransactionLock('user-pg', async () => 'committed')

    expect(out).toBe('committed')
    expect(mockWithTransaction).toHaveBeenCalledTimes(1)
    expect(txQuery.mock.calls).toEqual([
      ['SAVEPOINT mol_user_lock'],
      ['SELECT pg_advisory_xact_lock(hashtext($1))', ['molecule:user:user-pg']],
      ['RELEASE SAVEPOINT mol_user_lock'],
    ])
  })

  it('rolls back to savepoint and probes non-PostgreSQL pools (SQLite/MySQL) only once', async () => {
    const queries: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      queries.push(sql)
      if (sql.includes('pg_advisory_xact_lock')) {
        throw new Error('SqliteError: no such function: pg_advisory_xact_lock')
      }
      return { rows: [], rowCount: 0 }
    })
    const sqlitePool = { transaction: vi.fn() }
    wireTransactionalPoolMock(sqlitePool, txQuery)

    await withUserTransactionLock('user-sq', async () => 'first')
    await withUserTransactionLock('user-sq', async () => 'second')

    // Only the first call probed pg_advisory_xact_lock and rolled back to savepoint.
    expect(queries).toEqual([
      'SAVEPOINT mol_user_lock',
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'ROLLBACK TO SAVEPOINT mol_user_lock',
      'RELEASE SAVEPOINT mol_user_lock',
    ])
  })

  it('rethrows transient PostgreSQL deadlock errors without disabling advisory locks for the pool', async () => {
    let attempts = 0
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        attempts += 1
        if (attempts === 1) {
          const err = Object.assign(new Error('deadlock detected'), { code: '40P01' })
          throw err
        }
      }
      return { rows: [], rowCount: 0 }
    })
    const pgPool = { transaction: vi.fn() }
    wireTransactionalPoolMock(pgPool, txQuery)

    await expect(withUserTransactionLock('user-dl', async () => 'never')).rejects.toThrow(
      'deadlock detected',
    )
    // Subsequent call still attempts the advisory lock and succeeds.
    expect(await withUserTransactionLock('user-dl', async () => 'recovered')).toBe('recovered')
    expect(attempts).toBe(2)
  })

  it('skips in-process withUserLock and runs directly when getActiveTransaction() is already active', async () => {
    let releaseLockHolder!: () => void
    const holderGate = new Promise<void>((resolve) => {
      releaseLockHolder = resolve
    })
    let signalHolderInside!: () => void
    const holderInside = new Promise<void>((resolve) => {
      signalHolderInside = resolve
    })

    // Caller 1 holds in-process withUserLock('user-active-tx') and waits on an external DB lock.
    const holder = withUserLock('user-active-tx', async () => {
      signalHolderInside()
      await holderGate
      return 'holder-done'
    })
    await holderInside

    const acquireUserLock = vi.fn()
    const pgPool = { transaction: vi.fn() }
    mockHasPool.mockReturnValue(true)
    mockGetPool.mockReturnValue(pgPool)
    // Caller 2 already has an active DB transaction (simulating an outer transaction holding DB locks).
    mockGetActiveTransaction.mockReturnValue({ query: vi.fn() })

    const startedAt = Date.now()
    const nestedResult = await withUserTransactionLock(
      'user-active-tx',
      async () => {
        releaseLockHolder()
        return 'ran-in-active-tx'
      },
      { acquireUserLock },
    )
    const elapsedMs = Date.now() - startedAt

    expect(nestedResult).toBe('ran-in-active-tx')
    expect(await holder).toBe('holder-done')
    expect(elapsedMs).toBeLessThan(100)
    expect(mockWithTransaction).not.toHaveBeenCalled()
    expect(acquireUserLock).not.toHaveBeenCalled()
  })

  it('invokes hooks.acquireUserLock right after acquiring the PostgreSQL advisory lock', async () => {
    const events: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        events.push('tx:advisory_lock')
      }
      return { rows: [], rowCount: 0 }
    })
    const pgPool = { transaction: vi.fn() }
    wireTransactionalPoolMock(pgPool, txQuery)

    const perCallAcquire = vi.fn(async (uid: string) => {
      events.push(`hook:acquireUserLock:${uid}`)
    })

    const res = await withUserTransactionLock(
      'user-hook',
      async () => {
        events.push('body')
        return 'ok'
      },
      { acquireUserLock: perCallAcquire },
    )
    expect(res).toBe('ok')
    expect(events).toEqual(['tx:advisory_lock', 'hook:acquireUserLock:user-hook', 'body'])

    // Also respects globally configured hooks.acquireUserLock when no per-call hooks are passed.
    events.length = 0
    const globalAcquire = vi.fn(async (uid: string) => {
      events.push(`global:acquireUserLock:${uid}`)
    })
    configureUserResource({ acquireUserLock: globalAcquire })
    await withUserTransactionLock('user-global', async () => {
      events.push('body')
      return 'ok'
    })
    expect(events).toEqual(['tx:advisory_lock', 'global:acquireUserLock:user-global', 'body'])
  })
})

describe('secretCrypto', () => {
  it('passes plaintext through on write and read when no encryption provider is bonded', async () => {
    mockGet.mockReturnValue(undefined)
    const written = await encryptTwoFactorSecret('JBSWY3DPEHPK3PXP', 'u1')
    expect(written).toBe('JBSWY3DPEHPK3PXP')
    expect(await decryptTwoFactorSecret(written, 'u1')).toBe('JBSWY3DPEHPK3PXP')
  })

  it('encrypts with enc:v1: prefix and per-user AAD context when encryption bond is wired', async () => {
    const encBond = {
      encrypt: vi.fn(async (plain: string, ctx?: string) => `cipher(${plain}|${ctx ?? ''})`),
      decrypt: vi.fn(async (cipher: string, ctx?: string) => {
        const match = /^cipher\((.+)\|(.+)\)$/.exec(cipher)
        if (!match || match[2] !== ctx) throw new Error('AAD mismatch')
        return match[1]!
      }),
    }
    mockGet.mockImplementation((cat: string) => (cat === 'encryption' ? encBond : undefined))

    const stored = await encryptTwoFactorSecret('MY-SECRET', 'user-42')
    expect(stored.startsWith(TWO_FACTOR_SECRET_ENC_PREFIX)).toBe(true)
    expect(stored).not.toContain('enc:v1:MY-SECRET')
    expect(encBond.encrypt).toHaveBeenCalledWith('MY-SECRET', 'user-2fa:user-42')

    const decrypted = await decryptTwoFactorSecret(stored, 'user-42')
    expect(decrypted).toBe('MY-SECRET')
    expect(encBond.decrypt).toHaveBeenCalledWith(
      stored.slice(TWO_FACTOR_SECRET_ENC_PREFIX.length),
      'user-2fa:user-42',
    )

    // Cross-user AAD mismatch must fail decryption.
    await expect(decryptTwoFactorSecret(stored, 'other-user')).rejects.toThrow('AAD mismatch')
  })

  it('reads legacy plaintext rows without touching the encryption bond, and throws if enc:v1: has no bond', async () => {
    mockGet.mockReturnValue(undefined)
    expect(await decryptTwoFactorSecret('LEGACY-BASE32-SECRET', 'u1')).toBe('LEGACY-BASE32-SECRET')
    expect(mockGet).not.toHaveBeenCalled()

    await expect(decryptTwoFactorSecret('enc:v1:some-ciphertext', 'u1')).rejects.toThrow(
      /bonded encryption provider/i,
    )
  })
})

describe('recoveryCodes', () => {
  it('generates unambiguous 20-char XXXX-XXXX-XXXX-XXXX-XXXX codes and salted SHA-256 fallback hashes when no secret is set', () => {
    expect(DEFAULT_RECOVERY_CODE_LENGTH).toBe(20)
    const { codes, hashes } = generateRecoveryCodes()
    expect(codes).toHaveLength(10)
    expect(hashes).toHaveLength(10)
    expect(new Set(codes).size).toBe(10)

    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i]!
      const hash = hashes[i]!
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){4}$/,
      )
      expect(normalizeRecoveryCode(code)).toHaveLength(20)
      expect(code).not.toMatch(/[01OIL]/)
      expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/)
      expect(hash).not.toContain(normalizeRecoveryCode(code))
    }
  })

  it('matches codes case-/hyphen-/whitespace-insensitively and removes only the matched hash', () => {
    const { codes, hashes } = generateRecoveryCodes(4)
    const target = codes[2]!
    const variant = `  ${target.toLowerCase().replace('-', ' ')}  `

    const first = matchAndRemoveRecoveryCode(variant, hashes)
    expect(first.matched).toBe(true)
    expect(first.remaining).toHaveLength(3)
    expect(first.remaining).not.toContain(hashes[2])
    expect(first.remaining).toContain(hashes[0])
    expect(first.remaining).toContain(hashes[1])
    expect(first.remaining).toContain(hashes[3])

    // Single-use: replaying the same code against `remaining` fails.
    const replay = matchAndRemoveRecoveryCode(target, first.remaining)
    expect(replay.matched).toBe(false)
    expect(replay.remaining).toHaveLength(3)

    // Other unused codes still work.
    const other = matchAndRemoveRecoveryCode(codes[0]!, first.remaining)
    expect(other.matched).toBe(true)
    expect(other.remaining).toHaveLength(2)
  })

  it('parses JSON strings, string arrays, and invalid inputs safely', () => {
    expect(parseStoredRecoveryCodes('["a:1","b:2"]')).toEqual(['a:1', 'b:2'])
    expect(parseStoredRecoveryCodes(['a:1', 42, ''])).toEqual(['a:1'])
    expect(parseStoredRecoveryCodes('not-json')).toEqual([])
    expect(parseStoredRecoveryCodes(null)).toEqual([])
    expect(parseStoredRecoveryCodes(undefined)).toEqual([])
  })

  it('falls back cleanly without twoFactorRecoveryCodes on Postgres 42703 and SQLite missing-column errors', async () => {
    const pgErr = Object.assign(new Error('column "twoFactorRecoveryCodes" does not exist'), {
      code: '42703',
    })
    expect(isMissingRecoveryCodesColumnError(pgErr)).toBe(true)
    expect(
      isMissingRecoveryCodesColumnError(
        new Error('SqliteError: no such column: twoFactorRecoveryCodes'),
      ),
    ).toBe(true)
    expect(isMissingRecoveryCodesColumnError(new Error('connection reset'))).toBe(false)

    const writes: Array<Record<string, unknown>> = []
    const res = await writeSecretsWithRecoveryFallback(
      { twoFactorSecret: 'SEC', twoFactorRecoveryCodes: '["h1"]' },
      async (data) => {
        writes.push(data)
        if ('twoFactorRecoveryCodes' in data) throw pgErr
        return { affected: 1 }
      },
    )

    expect(res).toEqual({ result: { affected: 1 }, droppedRecoveryCodes: true })
    expect(writes).toEqual([
      { twoFactorSecret: 'SEC', twoFactorRecoveryCodes: '["h1"]' },
      { twoFactorSecret: 'SEC' },
    ])

    // Unrelated DB errors are rethrown rather than swallowed.
    await expect(
      writeSecretsWithRecoveryFallback({ twoFactorRecoveryCodes: '["h1"]' }, async () => {
        throw new Error('disk full')
      }),
    ).rejects.toThrow('disk full')
  })
})

describe('securityLimits', () => {
  it('enforces sliding-window caps, refunds, resets, and window expiration in memory', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T00:00:00.000Z'))

    const cfg = { max: 2, windowSeconds: 60 }
    expect((await checkSecurityLimit('k1', cfg)).allowed).toBe(true)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(true)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(true)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(false)

    await refundSecurityLimit('k1', 1)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(true)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(false)

    // Sliding window expires after 60s.
    vi.advanceTimersByTime(61_000)
    expect((await consumeSecurityLimit('k1', cfg)).allowed).toBe(true)

    await resetSecurityLimit('k1')
    expect((await checkSecurityLimit('k1', cfg)).remaining).toBe(2)
  })

  it('delegates to bonded rate-limit provider when present', async () => {
    const provider = {
      check: vi.fn(async () => ({ allowed: true, remaining: 4 })),
      consume: vi.fn(async () => ({ allowed: false, remaining: 0, retryAfter: 42 })),
      refund: vi.fn(async () => undefined),
      reset: vi.fn(async () => undefined),
    }
    mockGet.mockImplementation((cat: string) => (cat === 'rate-limit' ? provider : undefined))

    const res = await consumeSecurityLimit('sec:2fa:guess:u1', { max: 5, windowSeconds: 900 })
    expect(res).toEqual({ allowed: false, remaining: 0, retryAfterSeconds: 42 })
    expect(provider.consume).toHaveBeenCalledWith('sec:2fa:guess:u1', 1, {
      windowMs: 900_000,
      max: 5,
    })

    await refundSecurityLimit('sec:2fa:guess:u1', 1)
    expect(provider.refund).toHaveBeenCalledWith('sec:2fa:guess:u1', 1)

    await resetSecurityLimit('sec:2fa:guess:u1')
    expect(provider.reset).toHaveBeenCalledWith('sec:2fa:guess:u1')
  })
})
