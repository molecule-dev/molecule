/**
 * Security-critical tests for the password-reset token's single-use semantics
 * across BOTH handlers that consume it.
 *
 * Covers:
 * - `resetPassword` (the handler the emailed link posts to): the new password
 *   and the token clear are ONE WHERE-guarded updateMany matching the verified
 *   token hash, so two concurrent submissions of the same link cannot both
 *   succeed (mirroring the atomic consume in logIn.ts, commit 3fe080ba0).
 * - `logIn`: the one-time token is NOT consumed while the request can still be
 *   bounced by the 206 two-factor challenge — burning it there made the
 *   documented retry (same body plus `twoFactorToken`) always fail, spending a
 *   fresh reset link on every attempt for a 2FA account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted() ensures variables are available to hoisted vi.mock() factories.
// ---------------------------------------------------------------------------

const {
  mockGet,
  mockGetAnalytics,
  mockGetLogger,
  mockFindById,
  mockFindOne,
  mockUpdateById,
  mockUpdateMany,
  mockT,
  mockCompare,
  mockHash,
  mockSign,
  mockGetConfig,
  mockTwoFactorVerify,
} = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockGetAnalytics: vi.fn(() => ({
    track: vi.fn(() => ({ catch: vi.fn() })),
    identify: vi.fn(() => ({ catch: vi.fn() })),
  })),
  mockGetLogger: vi.fn(() => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  })),
  mockFindById: vi.fn(),
  mockFindOne: vi.fn(),
  mockUpdateById: vi.fn(),
  mockUpdateMany: vi.fn(),
  mockT: vi.fn((key: string) => key),
  mockCompare: vi.fn(),
  mockHash: vi.fn(),
  mockSign: vi.fn(() => 'mock-jwt-token'),
  mockGetConfig: vi.fn((key: string) => (key === 'NODE_ENV' ? 'production' : undefined)),
  mockTwoFactorVerify: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGet,
  getAnalytics: mockGetAnalytics,
  getLogger: mockGetLogger,
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findById: mockFindById,
  findOne: mockFindOne,
  updateById: mockUpdateById,
  updateMany: mockUpdateMany,
}))

vi.mock('@molecule/api-two-factor', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verify: mockTwoFactorVerify,
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: mockT,
}))

vi.mock('@molecule/api-password', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compare: mockCompare,
  hash: mockHash,
}))

vi.mock('@molecule/api-jwt/session.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sign: mockSign,
  decode: vi.fn(),
  verify: vi.fn(),
}))

vi.mock('@molecule/api-config', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGetConfig,
}))

// ---------------------------------------------------------------------------
// Imports under test (after mocks).
// ---------------------------------------------------------------------------

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import * as authorization from '../authorization.js'
import { logIn } from '../handlers/logIn.js'
import { RESET_TOKEN_TTL_MS, resetPassword } from '../handlers/resetPassword.js'
import { resetUserResourceHooks } from '../hooks.js'
import { propsSchema } from '../schema.js'
import { hashResetToken } from '../utilities/hashResetToken.js'
import { resetSecurityLimitsForTests } from '../utilities/securityLimits.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const testResource = { name: 'User', tableName: 'users', schema: propsSchema }

const makeReq = (body: Record<string, unknown>): MoleculeRequest =>
  ({
    body,
    params: {},
    query: {},
    headers: {},
    cookies: {},
  }) as MoleculeRequest

const makeRes = (): MoleculeResponse =>
  ({
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    send: vi.fn(),
    end: vi.fn(),
    set: vi.fn(),
    setHeader: vi.fn(),
    cookie: vi.fn(),
    clearCookie: vi.fn(),
    write: vi.fn(),
    locals: {},
  }) as MoleculeResponse

const USER_ID = 'user-reset'
const RESET_TOKEN = 'secure-reset-token-value-abc123'
const STORED_TOKEN = hashResetToken(RESET_TOKEN)
const FIVE_MIN_AGO = new Date(Date.now() - 1000 * 60 * 5).toISOString()

// Every handler binds its analytics instance at module load (one `getAnalytics()`
// call per imported handler), so the `user.login` event lands on one of these
// track mocks. Collected per test (beforeEach clears all of them).
const analyticsTracks = mockGetAnalytics.mock.results
  .map((r) => r.value?.track)
  .filter((t): t is ReturnType<typeof vi.fn> => typeof t === 'function')

/** The recorded `user.login` analytics events across every handler's analytics instance. */
function loginEvents(): Array<Record<string, unknown>> {
  return analyticsTracks
    .flatMap((track) => track.mock.calls.map((call) => call[0] as Record<string, unknown>))
    .filter((event) => event?.name === 'user.login')
}

/** An in-memory row + a conditional updateMany that mirrors a real WHERE-guarded write. */
function inMemorySecretsRow(initial: Record<string, unknown>): {
  row: Record<string, unknown>
  wire: () => void
} {
  const row: Record<string, unknown> = { id: USER_ID, ...initial }
  return {
    row,
    wire: () => {
      mockFindOne.mockImplementation(
        async (_table: string, conditions: Array<{ field: string; value: unknown }>) =>
          conditions.every((c) => row[c.field] === c.value) ? row : null,
      )
      mockFindById.mockImplementation(async (_table: string, _id: string) => row)
      mockUpdateMany.mockImplementation(
        async (
          _table: string,
          where: Array<{ field: string; operator: string; value?: unknown }>,
          patch: Record<string, unknown>,
        ) => {
          // The operators the handlers actually build: `=` and `is_null` for
          // the identity/token guards, and `<` for the 2FA replay guard (a
          // consumed code may only be replaced by a NEWER time step). Treating
          // `<` as `=` made that guard untestable — a refused replay and an
          // accepted fresh code looked identical to a fake that only compares.
          const matched = where.every((c) => {
            if (c.operator === 'is_null') return row[c.field] == null
            if (c.operator === '<') {
              const stored = row[c.field]
              return typeof stored === 'number' && typeof c.value === 'number' && stored < c.value
            }
            return row[c.field] === c.value
          })
          if (matched) Object.assign(row, patch)
          return { data: null, affected: matched ? 1 : 0 }
        },
      )
    },
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks()
  resetSecurityLimitsForTests()
  resetUserResourceHooks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ===== resetPassword: the emailed link is consumed ATOMICALLY =================

describe('resetPassword — the reset link is consumed atomically', () => {
  const handler = resetPassword(testResource)

  it('writes the new password and clears the token in ONE WHERE-guarded update', async () => {
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
    })
    mockHash.mockResolvedValue('new-hash')
    mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })
    mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })

    const result = await handler(
      makeReq({ token: RESET_TOKEN, password: 'new-password-1' }) as MoleculeRequest & {
        body: { token: string; password: string }
      },
    )

    expect(result).toEqual({ statusCode: 200, body: { success: true } })
    expect(mockHash).toHaveBeenCalledWith('new-password-1')
    // The single write is guarded on the token hash that was just verified —
    // only a request that flips the stored token to NULL can match a row.
    expect(mockUpdateMany).toHaveBeenCalledTimes(1)
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'passwordResetToken', operator: '=', value: STORED_TOKEN },
      ],
      {
        passwordHash: 'new-hash',
        passwordResetToken: null,
        passwordResetTokenAt: null,
        pendingTwoFactorSecret: null,
      },
    )
    // The old unconditional updateById write path is gone.
    expect(mockUpdateById).not.toHaveBeenCalled()
  })

  it('refuses with 401 when the guarded consume matches no row — another request spent the link', async () => {
    mockFindOne.mockResolvedValue({
      id: USER_ID,
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
    })
    mockHash.mockResolvedValue('new-hash')
    // The WHERE-guarded update matched nothing: a concurrent submission of the
    // same link already flipped the token to NULL between our read and write.
    // Pre-fix the unconditional updateById "succeeded" and BOTH requests got
    // a 200 — with different passwords, last write winning.
    mockUpdateMany.mockResolvedValue({ data: null, affected: 0 })
    const deleteByUserId = vi.fn().mockResolvedValue(undefined)
    mockGet.mockReturnValue({ deleteByUserId })

    const result = await handler(
      makeReq({ token: RESET_TOKEN, password: 'attacker-password' }) as MoleculeRequest & {
        body: { token: string; password: string }
      },
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 401,
        body: expect.objectContaining({ errorKey: 'user.error.invalidToken' }),
      }),
    )
    // The race loser must not wipe the account's sessions either — only the
    // request whose write actually landed owns the password change.
    expect(deleteByUserId).not.toHaveBeenCalled()
  })

  it('still confirms a token aged EXACTLY the TTL — the boundary the login gate must match', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-09T12:00:00.000Z'))
      mockFindOne.mockResolvedValue({
        id: USER_ID,
        passwordResetToken: STORED_TOKEN,
        // Issued exactly RESET_TOKEN_TTL_MS ago: the gate refuses only
        // `tokenAge > TTL`, so the boundary age itself is still valid. This
        // pins the reference behavior the logIn gate is claimed to equal.
        passwordResetTokenAt: new Date(Date.now() - RESET_TOKEN_TTL_MS).toISOString(),
      })
      mockHash.mockResolvedValue('boundary-hash')
      mockUpdateMany.mockResolvedValue({ data: null, affected: 1 })
      mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })

      const result = await handler(
        makeReq({ token: RESET_TOKEN, password: 'boundary-password' }) as MoleculeRequest & {
          body: { token: string; password: string }
        },
      )

      expect(result).toEqual({ statusCode: 200, body: { success: true } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets only ONE of two concurrent submissions of the same link succeed', async () => {
    const { row, wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
      passwordHash: 'old-hash',
    })
    wire()
    mockGet.mockReturnValue({ deleteByUserId: vi.fn().mockResolvedValue(undefined) })
    let seq = 0
    mockHash.mockImplementation(async () => `hash-${String.fromCharCode(65 + seq++)}`)

    const [first, second] = await Promise.all([
      handler(
        makeReq({ token: RESET_TOKEN, password: 'password-aaa' }) as MoleculeRequest & {
          body: { token: string; password: string }
        },
      ),
      handler(
        makeReq({ token: RESET_TOKEN, password: 'password-bbb' }) as MoleculeRequest & {
          body: { token: string; password: string }
        },
      ),
    ])

    const statuses = [first?.statusCode, second?.statusCode].sort()
    expect(statuses).toEqual([200, 401])
    // The link is spent and exactly one password — the winner's — is stored;
    // the loser's 401 did not overwrite it.
    expect(row.passwordResetToken).toBeNull()
    expect(row.passwordResetTokenAt).toBeNull()
    expect(['hash-A', 'hash-B']).toContain(row.passwordHash)
  })
})

// ===== logIn: the 2FA challenge must not burn the one-time reset link ========

describe('logIn — the reset token survives the 2FA challenge', () => {
  const handler = logIn(testResource)

  it('returns 206 WITHOUT consuming the reset token when 2FA is required', async () => {
    const { wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
      twoFactorSecret: 'SECRET',
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'twofa', twoFactorEnabled: true })

    const result = await handler(
      makeReq({ username: 'twofa', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )

    expect(result).toEqual({ statusCode: 206, body: { twoFactorRequired: true } })
    // Nothing was consumed: no step write (no code submitted), no token clear.
    expect(mockUpdateMany).not.toHaveBeenCalled()
  })

  it('completes the reset-token login on the retried request with the 2FA code', async () => {
    const { row, wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
      twoFactorSecret: 'SECRET',
      lastTwoFactorTimeStep: null,
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'twofa', twoFactorEnabled: true })
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 4242 })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'set').mockImplementation(() => 'mock-jwt-token')

    // 1) The challenge: 206, token still stored (verified above).
    const challenge = await handler(
      makeReq({ username: 'twofa', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )
    expect(challenge?.statusCode).toBe(206)

    // 2) The documented retry: same body plus the 2FA code. The token is
    //    still there, so this must complete — pre-fix the first request had
    //    already burned it and this was always a 403 that spent a fresh link.
    const completed = await handler(
      makeReq({ username: 'twofa', passwordResetToken: RESET_TOKEN, twoFactorToken: '123456' }),
      makeRes(),
    )

    expect(completed?.statusCode).toBe(200)
    expect(mockTwoFactorVerify).toHaveBeenCalledWith(
      expect.objectContaining({ secret: 'SECRET', token: '123456' }),
    )
    // Both one-time credentials are consumed by the completed login: the 2FA
    // time step first, then the reset token (each WHERE-guarded).
    expect(mockUpdateMany).toHaveBeenNthCalledWith(
      1,
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: 'is_null' },
      ],
      { lastTwoFactorTimeStep: 4242 },
    )
    expect(mockUpdateMany).toHaveBeenNthCalledWith(
      2,
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'passwordResetToken', operator: '=', value: STORED_TOKEN },
      ],
      { passwordResetToken: null, passwordResetTokenAt: null },
    )
    expect(row.passwordResetToken).toBeNull()
    expect(row.lastTwoFactorTimeStep).toBe(4242)
  })

  it('still refuses the login when the guarded token consume loses the race', async () => {
    const { wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'plain' })
    // Someone else's request flips the token to NULL between this request's
    // read and write; the WHERE-guarded clear then matches nothing → refused,
    // no session minted. (Override the in-memory row matcher: the READ still
    // sees the token — only the guarded write loses.)
    mockUpdateMany.mockResolvedValue({ data: null, affected: 0 })

    const result = await handler(
      makeReq({ username: 'plain', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 403,
        body: expect.objectContaining({ errorKey: 'user.error.invalidCredentials' }),
      }),
    )
    expect(mockGet).not.toHaveBeenCalled()
  })
})

// ===== logIn: an enabled-but-secretless 2FA account is refused, not let in ====

describe('logIn — 2FA is enforced from twoFactorEnabled alone', () => {
  const handler = logIn(testResource)

  it('refuses the login when 2FA is enabled but no secret is stored', async () => {
    // A half-applied state: the user row says 2FA is on, the secrets row has no
    // secret (a disable whose secret clear landed before its `twoFactorEnabled:
    // false` write, a half-applied enable, a repaired row). Gating the
    // challenge on `twoFactorEnabled && twoFactorSecret` made this state log the
    // caller in on the password ALONE — the challenge the account turned on was
    // silently dropped. `logInOAuth` refuses the same state outright, so this
    // path must not be the looser way in for it.
    const { wire } = inMemorySecretsRow({ passwordHash: 'real-hash' })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'half-2fa', twoFactorEnabled: true })
    mockCompare.mockResolvedValue(true)

    const result = await handler(
      makeReq({ username: 'half-2fa', password: 'right-password' }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 500,
        body: expect.objectContaining({
          errorKey: 'user.error.twoFactorVerificationUnavailable',
        }),
      }),
    )
    // No session was minted and no device was created: the password may well be
    // correct, but an unverifiable 2FA challenge must fail CLOSED.
    expect(mockGet).not.toHaveBeenCalled()
    expect(loginEvents()).toEqual([])
    expect(mockTwoFactorVerify).not.toHaveBeenCalled()
  })

  it('still challenges (206) a 2FA account whose secret IS stored', async () => {
    const { wire } = inMemorySecretsRow({ passwordHash: 'real-hash', twoFactorSecret: 'SECRET' })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'real-2fa', twoFactorEnabled: true })
    mockCompare.mockResolvedValue(true)

    const result = await handler(
      makeReq({ username: 'real-2fa', password: 'right-password' }),
      makeRes(),
    )

    expect(result).toEqual({ statusCode: 206, body: { twoFactorRequired: true } })
    expect(mockGet).not.toHaveBeenCalled()
  })
})

// ===== logIn: every password-carrying refusal runs one KDF (no timing oracle) =

describe('logIn — every password-carrying refusal runs one KDF', () => {
  // logIn caches the dummy bcrypt hash in a MODULE-level variable, and this
  // file used to share one imported instance across the whole suite: whether
  // `hash()` was called at all — and therefore what the cached dummy hash was —
  // depended on which test ran first. The OAuth-only test below failed under
  // `--sequence.shuffle` as soon as another test had warmed the cache, and the
  // secrets-row-missing test failed when run ALONE (`hash()` had no resolved
  // value, so `compare(password, undefined)` never matched `expect.any(String)`).
  // Re-importing the handler against a COLD module registry per test removes
  // both order dependencies.
  let handler: ReturnType<typeof logIn>
  // The analytics instance THIS test's fresh module binds at import. The
  // file-level `analyticsTracks` only holds the instances created by the
  // initial import, which a reset registry no longer produces.
  let tracks: Array<ReturnType<typeof vi.fn>>
  /** The recorded `user.login` events on this test's fresh handler instance. */
  const freshLoginEvents = (): Array<Record<string, unknown>> =>
    tracks
      .flatMap((track) => track.mock.calls.map((call) => call[0] as Record<string, unknown>))
      .filter((event) => event?.name === 'user.login')

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    const fresh = await import('../handlers/logIn.js')
    handler = fresh.logIn(testResource)
    tracks = mockGetAnalytics.mock.results
      .map((r) => r.value?.track)
      .filter((t): t is ReturnType<typeof vi.fn> => typeof t === 'function')
  })

  it('runs the dummy compare for an existing account that carries no password hash', async () => {
    // An OAuth-only account: no passwordHash was ever stored for it.
    const { wire } = inMemorySecretsRow({})
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'oauth' })
    mockHash.mockResolvedValue('dummy-hash')

    const result = await handler(
      makeReq({ username: 'oauth', password: 'a-password-guess' }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 403,
        body: expect.objectContaining({ errorKey: 'user.error.invalidCredentials' }),
      }),
    )
    // The refusal must run ONE KDF against the caller's password — the dummy
    // compare — so it costs the same as a wrong-password attempt on a password
    // account. Pre-fix this account was refused with NO compare at all: the
    // ~100-300ms KDF ran for "wrong password" and for "no such user" but not
    // here, so response timing on a known email separated "OAuth-only account"
    // from both — an account-existence oracle aimed at passwordless users.
    expect(mockHash).toHaveBeenCalledWith('molecule-dummy-password')
    expect(mockCompare).toHaveBeenCalledTimes(1)
    expect(mockCompare).toHaveBeenCalledWith('a-password-guess', 'dummy-hash')
    // Refused before anything was consumed or minted.
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('does not stack the dummy compare on top of a real compare for a wrong password', async () => {
    const { wire } = inMemorySecretsRow({ passwordHash: 'real-hash' })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'passworded' })
    mockCompare.mockResolvedValue(false)

    const result = await handler(
      makeReq({ username: 'passworded', password: 'wrong-password' }),
      makeRes(),
    )

    expect(result?.statusCode).toBe(403)
    // Exactly one KDF ran — the real compare. The dummy must fill only the
    // paths where no compare ran, never double every wrong-password attempt.
    expect(mockCompare).toHaveBeenCalledTimes(1)
    expect(mockCompare).toHaveBeenCalledWith('wrong-password', 'real-hash')
  })

  it('runs the dummy compare when the account exists but its secrets row is missing', async () => {
    // A user row whose secrets insert failed (logInOAuth logs-and-continues on
    // that failure): the refusal used to return 403 with NO compare at all, so
    // response timing separated "this account exists" from "no such user" and
    // from "wrong password" — each of which runs one KDF.
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'orphaned' })
    mockFindById.mockResolvedValue(undefined)
    // The dummy hash is derived from the bond's `hash()`; give that call a
    // value so the compare's second argument is deterministic whether this
    // test warms the module's cache or another test already did.
    mockHash.mockResolvedValue('dummy-hash')

    const result = await handler(
      makeReq({ username: 'orphaned', password: 'a-password-guess' }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 403,
        body: expect.objectContaining({ errorKey: 'user.error.invalidCredentials' }),
      }),
    )
    // One KDF ran — the dummy compare against the caller's password — putting
    // this refusal inside the timing band of its sibling refusals.
    expect(mockCompare).toHaveBeenCalledTimes(1)
    expect(mockCompare).toHaveBeenCalledWith('a-password-guess', 'dummy-hash')
    // Tracked like every other invalid-credentials refusal: a probe against
    // this account was refused either way.
    expect(freshLoginEvents().length).toBe(0)
    const failed = tracks
      .flatMap((track) => track.mock.calls.map((call) => call[0] as Record<string, unknown>))
      .filter((event) => event?.name === 'user.login_failed')
    expect(failed.length).toBeGreaterThan(0)
    // Refused before anything was consumed or minted.
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('derives the dummy hash ONCE for a burst of concurrent refusals', async () => {
    // The dummy hash is cached so the KDF it needs runs per PROCESS, not per
    // request. Handing the cache a value that is only assigned AFTER the await
    // (a plain `??=` on the resolved hash) defeated that for the one window
    // where it matters: a cold cache plus concurrent refusals — an
    // invalid-login burst is caller-controlled — ran one full-cost bcrypt hash
    // PER REQUEST instead of one in total.
    mockFindOne.mockResolvedValue(null)
    mockHash.mockResolvedValue('dummy-hash')
    mockCompare.mockResolvedValue(false)

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        handler(makeReq({ username: `ghost-${i}`, password: 'a-guess' }), makeRes()),
      ),
    )

    // One hash for the whole burst; each request still pays its own compare, so
    // every refusal keeps the same timing as a wrong-password attempt.
    expect(mockHash).toHaveBeenCalledTimes(1)
    expect(mockHash).toHaveBeenCalledWith('molecule-dummy-password')
    expect(mockCompare).toHaveBeenCalledTimes(8)
  })
})

// ===== logIn: TTL parity + analytics that reports the method actually used ====

describe('logIn — the reset-token TTL gate matches resetPassword, and analytics reports the method used', () => {
  const handler = logIn(testResource)

  it('refuses a token whose timestamp is in the future, like resetPassword does', async () => {
    const { wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      // An hour from NOW (a clock-skewed or tampered row): resetPassword's TTL
      // gate refuses `tokenAge < 0`. logIn mints an authenticated SESSION for
      // this same credential, so it must not be the looser of the two gates.
      passwordResetTokenAt: new Date(Date.now() + 1000 * 60 * 60).toISOString(),
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'skewed' })

    const result = await handler(
      makeReq({ username: 'skewed', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 403,
        body: expect.objectContaining({ errorKey: 'user.error.invalidCredentials' }),
      }),
    )
    // Refused before anything was consumed or minted.
    expect(mockUpdateMany).not.toHaveBeenCalled()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('reports "password" — not "reset_token" — when both were sent and the password authenticated', async () => {
    const { row, wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
      passwordHash: 'current-hash',
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'both' })
    mockCompare.mockResolvedValue(true)
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'set').mockImplementation(() => 'mock-jwt-token')

    const result = await handler(
      makeReq({ username: 'both', password: 'right-password', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )

    expect(result?.statusCode).toBe(200)
    // The password is what authenticated and the link was NOT spent, so the
    // login event must not claim a reset_token login — that made the
    // telemetry lie about which credential is still live.
    expect(loginEvents()).toEqual([expect.objectContaining({ properties: { method: 'password' } })])
    expect(row.passwordResetToken).toBe(STORED_TOKEN)
  })

  it('reports "reset_token" when the token is what authenticated', async () => {
    const { wire } = inMemorySecretsRow({
      passwordResetToken: STORED_TOKEN,
      passwordResetTokenAt: FIVE_MIN_AGO,
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'tokenonly' })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'set').mockImplementation(() => 'mock-jwt-token')

    const result = await handler(
      makeReq({ username: 'tokenonly', passwordResetToken: RESET_TOKEN }),
      makeRes(),
    )

    expect(result?.statusCode).toBe(200)
    expect(loginEvents()).toEqual([
      expect.objectContaining({ properties: { method: 'reset_token' } }),
    ])
  })

  it('accepts a token aged EXACTLY the TTL — the same boundary resetPassword applies', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-09T12:00:00.000Z'))
      const { row, wire } = inMemorySecretsRow({
        passwordResetToken: STORED_TOKEN,
        // Issued exactly RESET_TOKEN_TTL_MS ago. resetPassword's gate (the one
        // this gate is documented to match) still accepts `tokenAge === TTL`
        // — it refuses only `> TTL` — so the login path must accept it too.
        // The old inline `< 1000 * 60 * 60` here refused the boundary age,
        // making logIn STRICTER than the reset confirmation for the very same
        // credential: a link that still confirmed a reset could not log in.
        passwordResetTokenAt: new Date(Date.now() - RESET_TOKEN_TTL_MS).toISOString(),
      })
      wire()
      mockFindOne.mockResolvedValue({ id: USER_ID, username: 'boundary' })
      mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
      vi.spyOn(authorization, 'set').mockImplementation(() => 'mock-jwt-token')

      const result = await handler(
        makeReq({ username: 'boundary', passwordResetToken: RESET_TOKEN }),
        makeRes(),
      )

      expect(result?.statusCode).toBe(200)
      expect(loginEvents()).toEqual([
        expect.objectContaining({ properties: { method: 'reset_token' } }),
      ])
      expect(row.passwordResetToken).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

// ===== logIn: the 2FA time step is consumed atomically (replay protection) ===

describe('logIn — the 2FA time-step guard refuses a replayed code', () => {
  const handler = logIn(testResource)

  it('refuses a code whose time step was already consumed, and mints no session', async () => {
    // The stored step is the guard's whole job: `verify()` re-accepts the SAME
    // code for as long as its window lasts, so only the WHERE-guarded write
    // (which matches solely while the stored step is still OLDER than the code
    // being consumed) can refuse a replay. A fake that treats `<` as `=` could
    // not express either half of that, which is why this branch had no test.
    const { row, wire } = inMemorySecretsRow({
      passwordHash: 'real-hash',
      twoFactorSecret: 'SECRET',
      lastTwoFactorTimeStep: 4242,
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'twofa', twoFactorEnabled: true })
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 4242 })

    const result = await handler(
      makeReq({ username: 'twofa', password: 'right-password', twoFactorToken: '123456' }),
      makeRes(),
    )

    expect(result).toEqual(
      expect.objectContaining({
        statusCode: 403,
        body: expect.objectContaining({ errorKey: 'user.error.invalidTwoFactorToken' }),
      }),
    )
    // No session was minted, and the consumed step is untouched — the loser's
    // guarded write matched no row.
    expect(mockGet).not.toHaveBeenCalledWith('device')
    expect(row.lastTwoFactorTimeStep).toBe(4242)
  })

  it('accepts a NEWER time step and persists it', async () => {
    const { row, wire } = inMemorySecretsRow({
      passwordHash: 'real-hash',
      twoFactorSecret: 'SECRET',
      lastTwoFactorTimeStep: 4242,
    })
    wire()
    mockFindOne.mockResolvedValue({ id: USER_ID, username: 'twofa', twoFactorEnabled: true })
    mockCompare.mockResolvedValue(true)
    mockTwoFactorVerify.mockResolvedValue({ valid: true, timeStep: 4243 })
    mockGet.mockReturnValue({ createOrUpdate: vi.fn().mockResolvedValue('device-id') })
    vi.spyOn(authorization, 'set').mockImplementation(() => 'mock-jwt-token')

    const result = await handler(
      makeReq({ username: 'twofa', password: 'right-password', twoFactorToken: '654321' }),
      makeRes(),
    )

    expect(result?.statusCode).toBe(200)
    // The step is only ever advanced: the guard matches a stored step STRICTLY
    // older than the one being consumed.
    expect(mockUpdateMany).toHaveBeenCalledWith(
      'usersSecrets',
      [
        { field: 'id', operator: '=', value: USER_ID },
        { field: 'lastTwoFactorTimeStep', operator: '<', value: 4243 },
      ],
      { lastTwoFactorTimeStep: 4243 },
    )
    expect(row.lastTwoFactorTimeStep).toBe(4243)
  })
})
