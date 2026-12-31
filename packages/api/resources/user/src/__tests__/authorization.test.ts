/**
 * Tests for JWT session authorization (set + verifyMiddleware).
 *
 * Covers cookie security attributes, auth bypass prevention (no decode fallback),
 * and auto-refresh behaviour.
 *
 * @module
 */

import { createServer } from 'node:http'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockSign, mockVerify, mockDecode, mockGetConfig, mockGet, mockLogger } = vi.hoisted(() => ({
  mockSign: vi.fn(),
  mockVerify: vi.fn(),
  mockDecode: vi.fn(),
  mockGetConfig: vi.fn(),
  mockGet: vi.fn(),
  mockLogger: { error: vi.fn(), warn: vi.fn() },
}))

vi.mock('@molecule/api-jwt/session.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sign: mockSign,
  signSync: mockSign,
  verify: mockVerify,
  decode: mockDecode,
}))

vi.mock('@molecule/api-config', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGetConfig,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGet,
  getLogger: () => mockLogger,
}))

vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  randomUUID: () => 'test-uuid-1234',
}))

// Import after mocks are set up.
const { get } = await import('@molecule/api-bond')
const {
  set,
  verifyMiddleware,
  getAuthCookieName,
  getAuthCookieOptions,
  invalidateDeviceExistsCache,
  invalidateAllDeviceExistsCache,
  getConfiguredAuthScheme,
  DEFAULT_AUTH_SCHEME,
  ALLOW_COOKIE_SESSION_LOCALS_KEY,
  AUTH_SESSION_SOURCE_LOCALS_KEY,
  AUTH_SCHEME_LOCALS_KEY,
  AUTH_TOKEN_LOCALS_KEY,
} = await import('../authorization.js')

/** Helper to build a mock request. */
function makeReq(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    headers: {},
    ...overrides,
  }
}

/** Helper to build a mock response. */
function makeRes(): Record<string, unknown> & {
  setHeader: ReturnType<typeof vi.fn>
  cookie: ReturnType<typeof vi.fn>
  locals: Record<string, unknown>
} {
  return {
    setHeader: vi.fn(),
    cookie: vi.fn(),
    locals: {},
  }
}

describe('a header-only mount after a cookie-authenticated mount', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    invalidateAllDeviceExistsCache()
    mockGetConfig.mockReturnValue('test')
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
  })

  it.each(['invalid-signature', 'missing-device', 'revoked-device'])(
    'rejects the inherited cookie session when the header has %s',
    async (failure) => {
      const browserSession = { userId: 'browser-user', deviceId: 'browser-device' }
      mockVerify.mockImplementation((token: string) => {
        if (token === 'browser-cookie') return browserSession
        if (failure === 'invalid-signature') throw new Error('invalid signature')
        return {
          userId: 'header-user',
          ...(failure === 'missing-device' ? {} : { deviceId: 'revoked' }),
        }
      })
      mockGet.mockReturnValue({ exists: vi.fn(async (id: string) => id !== 'revoked') })
      const req = makeReq({
        headers: { authorization: 'ServiceKey rejected-header' },
        cookies: { token: 'browser-cookie' },
      })
      const res = makeRes()
      await verifyMiddleware({ allowCookieSession: true })(req as never, res as never, vi.fn())
      expect(res.locals.session).toBe(browserSession)
      expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBe('cookie')

      const next = vi.fn()
      await verifyMiddleware({ scheme: 'ServiceKey', allowCookieSession: false })(
        req as never,
        res as never,
        next,
      )
      expect(res.locals.session).toBeUndefined()
      expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBeUndefined()
      expect(res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY]).toBe(false)
      expect(next).toHaveBeenCalledOnce()
      // The protected endpoint retains its own error envelope; authentication stays optional.
      expect(res.locals.session ? 200 : 401).toBe(401)
    },
  )

  it('replaces the inherited cookie with a valid header session', async () => {
    const browser = { userId: 'browser-user', deviceId: 'browser-device' }
    const header = { userId: 'service-user', deviceId: 'service-device' }
    mockVerify.mockImplementation((token: string) =>
      token === 'browser-cookie' ? browser : header,
    )
    mockGet.mockReturnValue({ exists: vi.fn(async () => true) })
    const req = makeReq({
      headers: { authorization: 'ServiceKey accepted-header' },
      cookies: { token: 'browser-cookie' },
    })
    const res = makeRes()
    await verifyMiddleware({ allowCookieSession: true })(req as never, res as never, vi.fn())
    expect(res.locals.session).toBe(browser)
    await verifyMiddleware({ scheme: 'ServiceKey', allowCookieSession: false })(
      req as never,
      res as never,
      vi.fn(),
    )
    expect(res.locals.session).toBe(header)
    expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBe('header')
    expect(res.locals[AUTH_TOKEN_LOCALS_KEY]).toBe('accepted-header')
  })

  it('keeps explicit cookie authentication for a browser-only endpoint', async () => {
    const browser = { userId: 'browser-user', deviceId: 'browser-device' }
    mockVerify.mockReturnValue(browser)
    mockGet.mockReturnValue({ exists: vi.fn(async () => true) })
    const res = makeRes()
    await verifyMiddleware({ allowCookieSession: true })(
      makeReq({ cookies: { token: 'browser-cookie' } }) as never,
      res as never,
      vi.fn(),
    )
    expect(res.locals.session).toBe(browser)
    expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBe('cookie')
  })
})

describe('authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // ---------------------------------------------------------------
  // set
  // ---------------------------------------------------------------
  describe('set', () => {
    it('sets Authorization header with Bearer token', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1' } as never)

      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
    })

    it('sets cookie with httpOnly: true', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.cookie).toHaveBeenCalledWith(
        'sessionId',
        'sid',
        expect.objectContaining({ httpOnly: true }),
      )
    })

    it('production: sets every cookie SameSite=Lax + Secure, no Partitioned (top-level default)', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.cookie).toHaveBeenCalled()
      for (const call of res.cookie.mock.calls) {
        const opts = call[2] as Record<string, unknown>
        expect(opts.sameSite).toBe('lax')
        expect(opts.secure).toBe(true)
        expect(opts.partitioned).toBeUndefined()
        expect(opts.path).toBe('/')
      }
    })

    it('cross-site preview (MOL_CROSS_SITE_COOKIES=1): every cookie is SameSite=None + Secure + Partitioned', () => {
      // The molecule.dev live preview renders the app in a cross-site iframe
      // (127.0.0.1 inside localhost:3000); a Lax cookie is neither stored nor sent
      // there, so the session vanished on every reload. None + Secure + Partitioned
      // (CHIPS) is what keeps it alive. Gated on the platform-set preview flag —
      // NOT on NODE_ENV — so it never touches top-level (IDE / local) sessions.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) =>
        key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'development' : '',
      )
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.cookie).toHaveBeenCalled()
      for (const call of res.cookie.mock.calls) {
        const opts = call[2] as Record<string, unknown>
        expect(opts.sameSite).toBe('none')
        expect(opts.secure).toBe(true) // SameSite=None REQUIRES Secure
        expect(opts.partitioned).toBe(true)
        expect(opts.path).toBe('/')
      }
    })

    it('dev top-level (no preview flag): plain Lax, NOT Secure, NOT Partitioned — the original dev posture', () => {
      // The molecule.dev IDE itself and a locally-run app are top-level docs, so
      // they must stay Lax. Forcing None/Partitioned here is what duplicated the
      // browser's existing Lax cookie into a second jar and broke auth.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.cookie).toHaveBeenCalled()
      for (const call of res.cookie.mock.calls) {
        const opts = call[2] as Record<string, unknown>
        expect(opts.sameSite).toBe('lax')
        expect(opts.secure).toBe(false)
        expect(opts.partitioned).toBeUndefined()
        expect(opts.path).toBe('/')
      }
    })

    it('sets cookie maxAge to 7 days (604800000ms)', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const cookieOptions = res.cookie.mock.calls[0]?.[2] as Record<string, unknown>
      expect(cookieOptions.maxAge).toBe(1000 * 60 * 60 * 24 * 7) // 604800000
    })

    it('sets cookie secure to true when NODE_ENV=production', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const cookieOptions = res.cookie.mock.calls[0]?.[2] as Record<string, unknown>
      expect(cookieOptions.secure).toBe(true)
    })

    it('sets cookie secure to false when NODE_ENV is not production (top-level dev)', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const cookieOptions = res.cookie.mock.calls[0]?.[2] as Record<string, unknown>
      expect(cookieOptions.secure).toBe(false)
    })

    it('cross-site preview forces Secure even outside production (SameSite=None requires it)', () => {
      // Secure over http is permitted on the potentially-trustworthy localhost /
      // 127.0.0.1 preview origins, so None+Secure is valid in the dev preview.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) =>
        key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'development' : '',
      )
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const cookieOptions = res.cookie.mock.calls[0]?.[2] as Record<string, unknown>
      expect(cookieOptions.secure).toBe(true)
    })

    it('generates session.id if missing', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()
      const session = { userId: 'u1', deviceId: 'd1' } as Record<string, unknown>

      set(makeReq() as never, res as never, session as never)

      expect(session.id).toBe('test-uuid-1234')
      expect(res.cookie).toHaveBeenCalledWith('sessionId', 'test-uuid-1234', expect.any(Object))
    })

    it('does not set header or cookie when sign returns falsy', () => {
      mockSign.mockReturnValue(null)
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1' } as never)

      expect(res.setHeader).not.toHaveBeenCalled()
      expect(res.cookie).not.toHaveBeenCalled()
    })

    it('writes NO cookies when the mount that passed the request is token-only, header still set', () => {
      // The option turns the cookie off in both directions: a token-only API must not
      // hand the client a session cookie at sign-in, or a cookie-jar client (Hurl,
      // `curl -b`) is authenticated on the next "no auth" request.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()
      res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY] = false

      const token = set(
        makeReq() as never,
        res as never,
        { userId: 'u1', deviceId: 'd1', id: 'sid' } as never,
      )

      expect(token).toBe('jwt-token-xyz')
      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
      expect(res.cookie).not.toHaveBeenCalled()
    })

    it('still writes the session cookies when the policy allows them (explicit and absent)', () => {
      // The default must not move: every scaffolded browser app restores its session
      // from these cookies, and a direct `set()` caller never passes a mount at all.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')

      for (const policy of [true, undefined]) {
        const res = makeRes()
        if (policy !== undefined) res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY] = policy

        set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

        expect(res.cookie).toHaveBeenCalledWith('mol_auth', '1', expect.any(Object))
      }
    })

    // C2-1: in production the auth cookies must be `__Host-` prefixed so a
    // sibling subdomain (tenant preview) cannot create a colliding
    // `.molecule.dev`-scoped duplicate that shadows the real session cookie.
    it('uses __Host- prefixed cookie names in production (unshadowable)', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const names = res.cookie.mock.calls.map((c) => c[0])
      expect(names).toContain('__Host-token')
      expect(names).toContain('__Host-sessionId')
      // `__Host-` REQUIRES Secure + Path=/ + no Domain on every such cookie.
      for (const call of res.cookie.mock.calls) {
        const options = call[2] as Record<string, unknown>
        expect(options.secure).toBe(true)
        expect(options.path).toBe('/')
        expect(options.domain).toBeUndefined()
      }
    })

    it('uses plain (un-prefixed) cookie names outside production', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
      const res = makeRes()

      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      const names = res.cookie.mock.calls.map((c) => c[0])
      expect(names).toContain('token')
      expect(names).toContain('sessionId')
      expect(names).not.toContain('__Host-token')
      expect(names).not.toContain('__Host-sessionId')
    })

    // ---------------------------------------------------------------
    // The session contract: a token without a deviceId authenticates
    // nothing, so set() refuses to mint one (xr-flash-m100: the run's own
    // hand-typed `get<{ createOrUpdate(): Promise<{ id }> }>('device')`
    // made `device.id` undefined and signed a session that answered 401 on
    // every request — silently, at sign-in).
    // ---------------------------------------------------------------
    describe('refuses to mint a session its own verify path would reject', () => {
      it('throws when deviceId is missing, and signs nothing', () => {
        const res = makeRes()

        expect(() => set(makeReq() as never, res as never, { userId: 'u1' } as never)).toThrow(
          /deviceId/,
        )

        // The failure has to be AT SIGN-IN: nothing signed, nothing handed out.
        expect(mockSign).not.toHaveBeenCalled()
        expect(res.setHeader).not.toHaveBeenCalled()
        expect(res.cookie).not.toHaveBeenCalled()
      })

      it('names the call that supplies the deviceId and what it resolves to', () => {
        expect(() =>
          set(makeReq() as never, makeRes() as never, { userId: 'u1' } as never),
        ).toThrow(/createOrUpdate/)
        expect(() =>
          set(makeReq() as never, makeRes() as never, { userId: 'u1' } as never),
        ).toThrow(/device id STRING/)
      })

      it('rejects the m100 value: an undefined deviceId from a hand-typed generic', () => {
        // `device.id` off `get<{ createOrUpdate(): Promise<{ id: string }> }>('device')`:
        // the generic is the model's own, so typecheck was green and the value was undefined.
        const device = undefined as unknown as { id: string }
        const session = { userId: 'u1', deviceId: device?.id } as never

        expect(() => set(makeReq() as never, makeRes() as never, session)).toThrow(/undefined/)
      })

      it('rejects a non-string, and an empty, deviceId', () => {
        // A placeholder (`''`, `'unknown'` is a string but names no row — that one the
        // middleware catches), a number, or a whole row instead of its id.
        expect(() =>
          set(makeReq() as never, makeRes() as never, { userId: 'u1', deviceId: '' } as never),
        ).toThrow(/deviceId/)
        expect(() =>
          set(makeReq() as never, makeRes() as never, { userId: 'u1', deviceId: 123 } as never),
        ).toThrow(/123/)
        expect(() =>
          set(
            makeReq() as never,
            makeRes() as never,
            { userId: 'u1', deviceId: { id: 'd1' } } as never,
          ),
        ).toThrow(/deviceId/)
      })

      it('throws when userId is missing too (the middleware needs both)', () => {
        expect(() =>
          set(makeReq() as never, makeRes() as never, { deviceId: 'd1' } as never),
        ).toThrow(/userId/)
      })

      it('mints the token when the device id the accessor resolved to is passed (the JSDoc sequence)', async () => {
        mockSign.mockReturnValue('jwt-token-xyz')
        mockGetConfig.mockReturnValue('test')
        // The typed accessor's contract: createOrUpdate RESOLVES TO THE ID STRING.
        const createOrUpdate = vi.fn(async () => 'device-1')
        mockGet.mockReturnValue({ createOrUpdate })
        const res = makeRes()

        const deviceId = await get<{ createOrUpdate(u: string, n: string): Promise<string> }>(
          'device',
        )?.createOrUpdate('u1', 'web')
        const token = set(makeReq() as never, res as never, { userId: 'u1', deviceId } as never)

        expect(createOrUpdate).toHaveBeenCalledWith('u1', 'web')
        expect(token).toBe('jwt-token-xyz')
        expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
      })
    })
  })

  // ---------------------------------------------------------------
  // getAuthCookieName (exported resolver, C2-1)
  // ---------------------------------------------------------------
  describe('getAuthCookieName', () => {
    it('prefixes with __Host- in production', () => {
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
      expect(getAuthCookieName('token')).toBe('__Host-token')
      expect(getAuthCookieName('sessionId')).toBe('__Host-sessionId')
      expect(getAuthCookieName('oauth_state')).toBe('__Host-oauth_state')
    })

    it('returns the plain name outside production', () => {
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
      expect(getAuthCookieName('token')).toBe('token')
    })
  })

  // ---------------------------------------------------------------
  // getAuthCookieOptions (single source of truth for set + clear)
  // ---------------------------------------------------------------
  describe('getAuthCookieOptions', () => {
    it('cross-site preview (MOL_CROSS_SITE_COOKIES=1): Secure + SameSite=None + Partitioned + Path=/', () => {
      mockGetConfig.mockImplementation((key: string) =>
        key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'development' : '',
      )
      expect(getAuthCookieOptions()).toEqual({
        secure: true,
        sameSite: 'none',
        partitioned: true,
        path: '/',
      })
    })

    it('cross-site preview wins even in production (the preview app is cross-site either way)', () => {
      mockGetConfig.mockImplementation((key: string) =>
        key === 'MOL_CROSS_SITE_COOKIES' ? '1' : key === 'NODE_ENV' ? 'production' : '',
      )
      expect(getAuthCookieOptions()).toEqual({
        secure: true,
        sameSite: 'none',
        partitioned: true,
        path: '/',
      })
    })

    it('production, top-level: Secure + SameSite=Lax + Path=/, no Partitioned', () => {
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : ''))
      expect(getAuthCookieOptions()).toEqual({ secure: true, sameSite: 'lax', path: '/' })
    })

    it('development, top-level: NOT Secure + SameSite=Lax + Path=/ (original dev posture)', () => {
      mockGetConfig.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'development' : ''))
      expect(getAuthCookieOptions()).toEqual({ secure: false, sameSite: 'lax', path: '/' })
    })

    it('set() writes mol_auth with the exact getAuthCookieOptions() across cross-site, prod, and dev', () => {
      mockSign.mockReturnValue('jwt-token-xyz')
      const cases = [
        {
          env: { MOL_CROSS_SITE_COOKIES: '1', NODE_ENV: 'development' },
          expected: {
            secure: true,
            sameSite: 'none',
            partitioned: true,
            path: '/',
            httpOnly: false,
          },
        },
        {
          env: { MOL_CROSS_SITE_COOKIES: '1', NODE_ENV: 'production' },
          expected: {
            secure: true,
            sameSite: 'none',
            partitioned: true,
            path: '/',
            httpOnly: false,
          },
        },
        {
          env: { MOL_CROSS_SITE_COOKIES: '', NODE_ENV: 'production' },
          expected: { secure: true, sameSite: 'lax', path: '/', httpOnly: false },
        },
        {
          env: { MOL_CROSS_SITE_COOKIES: '', NODE_ENV: 'development' },
          expected: { secure: false, sameSite: 'lax', path: '/', httpOnly: false },
        },
      ] as const

      for (const { env, expected } of cases) {
        mockGetConfig.mockImplementation((key: string) =>
          key in env ? env[key as keyof typeof env] : '',
        )
        const res = makeRes()
        set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)
        const hintCall = res.cookie.mock.calls.find((call) => call[0] === 'mol_auth')
        expect(hintCall?.[1]).toBe('1')
        expect(hintCall?.[2]).toMatchObject(expected)
        if (!('partitioned' in expected)) {
          expect((hintCall?.[2] as Record<string, unknown>).partitioned).toBeUndefined()
        }
      }
    })
  })

  // ---------------------------------------------------------------
  // verifyMiddleware
  // ---------------------------------------------------------------
  describe('verifyMiddleware', () => {
    const middleware = verifyMiddleware()

    it('calls next() when no Authorization header', async () => {
      const next = vi.fn()

      await middleware(makeReq() as never, makeRes() as never, next)

      expect(next).toHaveBeenCalled()
    })

    it('calls next() when Authorization header is not Bearer', async () => {
      const next = vi.fn()
      const req = makeReq({ headers: { authorization: 'Basic abc123' } })

      await middleware(req as never, makeRes() as never, next)

      expect(next).toHaveBeenCalled()
    })

    it('does NOT fall back to decode() when verify fails (auth bypass prevention)', async () => {
      const next = vi.fn()
      mockVerify.mockImplementation(() => {
        throw new Error('token expired')
      })
      const req = makeReq({ headers: { authorization: 'Bearer expired-token' } })
      const res = makeRes()

      await middleware(req as never, res as never, next)

      // decode should NOT be called as a fallback to accept unverified tokens
      expect(mockDecode).not.toHaveBeenCalled()
      expect(res.locals.session).toBeUndefined()
      expect(next).toHaveBeenCalled()
    })

    it('sets res.locals.session on valid token', async () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) }) // fresh token
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-token' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBe(session)
      expect(next).toHaveBeenCalled()
    })

    it('accepts the Token scheme as well as Bearer (Django REST / RealWorld clients)', async () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Token valid-token' } }) as never,
        res as never,
        next,
      )

      expect(mockVerify).toHaveBeenCalledWith('valid-token')
      expect(res.locals.session).toBe(session)
    })

    it('accepts the token cookie when no header is sent, unless allowCookieSession is false', async () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const withCookie = () => ({ ...makeReq({ headers: {} }), cookies: { token: 'cookie-token' } })

      const browser = makeRes()
      await middleware(withCookie() as never, browser as never, vi.fn())
      expect(mockVerify).toHaveBeenCalledWith('cookie-token')
      expect(browser.locals.session).toBe(session)

      mockVerify.mockClear()
      const api = makeRes()
      const next = vi.fn()
      await verifyMiddleware({ allowCookieSession: false })(
        withCookie() as never,
        api as never,
        next,
      )
      expect(mockVerify).not.toHaveBeenCalled()
      expect(api.locals.session).toBeUndefined()
      expect(next).toHaveBeenCalled()
    })

    // 2026-11-22 review: tenant apps share a parent domain that is not a public suffix, so a
    // sibling app's page could send a body-less POST that the Lax session cookie authenticated.
    describe('cookie writes started by another site', () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      const request = (method: string, headers: Record<string, string>) => ({
        ...makeReq({ method, headers }),
        cookies: { token: 'cookie-token' },
      })
      const run = async (req: Record<string, unknown>, options?: { trustedOrigins?: string[] }) => {
        const res = makeRes()
        const next = vi.fn()
        await verifyMiddleware(options)(req as never, res as never, next)
        expect(next).toHaveBeenCalledTimes(1)
        return res.locals.session
      }
      beforeEach(() => {
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        mockGetConfig.mockImplementation((key: string) =>
          key === 'APP_ORIGIN' ? 'https://app.example.com, https://admin.example.com' : '',
        )
      })

      it('ignores the cookie on a same-site or cross-site POST/PATCH/DELETE', async () => {
        const sibling = { 'sec-fetch-site': 'same-site', origin: 'https://other.example.com' }
        expect(await run(request('POST', sibling))).toBeUndefined()
        expect(await run(request('DELETE', sibling))).toBeUndefined()
        const foreign = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.test' }
        expect(await run(request('PATCH', foreign))).toBeUndefined()
        expect(mockVerify).not.toHaveBeenCalled()
        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('cross-site write from origin https://evil.test'),
        )
      })

      it("keeps the cookie for the app's own pages, user-started requests, reads and non-browser clients", async () => {
        expect(await run(request('POST', { 'sec-fetch-site': 'same-origin' }))).toBe(session)
        expect(await run(request('POST', { 'sec-fetch-site': 'none' }))).toBe(session)
        expect(await run(request('GET', { 'sec-fetch-site': 'cross-site' }))).toBe(session)
        expect(await run(request('POST', {}))).toBe(session)
      })

      it('keeps the cookie for an origin in APP_ORIGIN or trustedOrigins', async () => {
        const from = (origin: string) => ({ 'sec-fetch-site': 'same-site', origin })
        expect(await run(request('POST', from('https://admin.example.com')))).toBe(session)
        expect(await run(request('POST', from('https://ops.example.com')))).toBeUndefined()
        expect(
          await run(request('POST', from('https://ops.example.com')), {
            trustedOrigins: ['https://ops.example.com/'],
          }),
        ).toBe(session)
      })

      it('never affects a header credential', async () => {
        const headers = {
          authorization: 'Bearer header-token',
          'sec-fetch-site': 'cross-site',
          origin: 'https://evil.test',
        }
        expect(await run(request('POST', headers))).toBe(session)
        expect(mockVerify).toHaveBeenCalledWith('header-token')
      })
    })

    it('records the mount policy on res.locals even on a request that carries no token', async () => {
      // The sign-in request (POST /users/login) resolves no session — but the policy
      // must already be on the response, because THAT is the request `set()` writes
      // the cookies on. Recording it behind the token lookup would let the first
      // sign-in fill the client's cookie jar.
      const res = makeRes()
      const next = vi.fn()

      await verifyMiddleware({ allowCookieSession: false })(makeReq() as never, res as never, next)

      expect(res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY]).toBe(false)
      expect(next).toHaveBeenCalled()
    })

    it('a token-only mount drops a session an earlier laxer mount resolved from the cookie', async () => {
      // The scaffold mounts verifyMiddleware twice — server.ts's `preApiRouter` first
      // (default options, sees every /api request) and App/router.ts after it. Without
      // this the app's own routes still read res.locals.session off the cookie and
      // answer 200 where a spec expects 401 on its "no auth" step.
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })

      const res = makeRes()
      await middleware(
        { ...makeReq({ headers: {} }), cookies: { token: 'cookie-token' } } as never,
        res as never,
        vi.fn(),
      )
      expect(res.locals.session).toBe(session)
      expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBe('cookie')

      mockVerify.mockClear()
      await verifyMiddleware({ allowCookieSession: false })(
        makeReq({ headers: {} }) as never,
        res as never,
        vi.fn(),
      )

      expect(res.locals.session).toBeUndefined()
      expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBeUndefined()
      expect(mockVerify).not.toHaveBeenCalled()
    })

    it('a token-only mount keeps a session an earlier mount resolved from the HEADER', async () => {
      // A token-only API accepts credentials the client actually sent; only the
      // cookie is refused.
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })

      const res = makeRes()
      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-token' } }) as never,
        res as never,
        vi.fn(),
      )
      expect(res.locals[AUTH_SESSION_SOURCE_LOCALS_KEY]).toBe('header')

      await verifyMiddleware({ allowCookieSession: false })(
        makeReq({ headers: {} }) as never,
        res as never,
        vi.fn(),
      )

      expect(res.locals.session).toBe(session)
    })

    it('a later token-only mount owns the sign-in cookies of the request (the scaffold double mount)', async () => {
      // server.ts's `preApiRouter` mount runs first with default options; the app's
      // own mount, one line later in App/router.ts, is the one whose policy the
      // handler's `set()` reads. Both orders must leave the jar empty.
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()

      await middleware(makeReq({ headers: {} }) as never, res as never, vi.fn())
      await verifyMiddleware({ allowCookieSession: false })(
        makeReq({ headers: {} }) as never,
        res as never,
        vi.fn(),
      )
      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.cookie).not.toHaveBeenCalled()
      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
    })

    it('a token-only sign-in response carries the header and no cookie (the Hurl jar stays empty)', async () => {
      // The whole m70 shape in one test: POST /users/login through the app's own
      // token-only mount, then the handler mints the session. The client must come out
      // with a token it sends as a header and NOTHING the runner will replay on the
      // next request.
      mockVerify.mockReturnValue(null)
      mockDecode.mockReturnValue(null)
      mockSign.mockReturnValue('jwt-token-xyz')
      mockGetConfig.mockReturnValue('test')
      const res = makeRes()

      await verifyMiddleware({ allowCookieSession: false })(
        makeReq({ headers: {} }) as never,
        res as never,
        vi.fn(),
      )
      set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
      expect(res.cookie).not.toHaveBeenCalled()
    })

    it('requires both userId and deviceId in session', async () => {
      mockVerify.mockReturnValue({ userId: 'u1' }) // missing deviceId
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer partial-token' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBeUndefined()
      expect(next).toHaveBeenCalled()
    })

    it('calls next() even on expired/invalid token (does not crash)', async () => {
      mockVerify.mockImplementation(() => {
        throw new Error('invalid signature')
      })
      const next = vi.fn()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer bad-token' } }) as never,
        makeRes() as never,
        next,
      )

      expect(next).toHaveBeenCalled()
    })

    it('auto-refreshes token when old enough', async () => {
      const session = { userId: 'u1', deviceId: 'd1', id: 'sid' }
      mockVerify.mockReturnValue(session)
      // iat 2 hours ago — well past the 30-minute default refresh threshold
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) - 7200 })
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return 'test'
      })
      mockSign.mockReturnValue('refreshed-token')
      const mockUpdateLastSeen = vi.fn().mockResolvedValue(undefined)
      mockGet.mockReturnValue({ updateLastSeen: mockUpdateLastSeen })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer old-token' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBe(session)
      expect(mockSign).toHaveBeenCalledWith(session)
      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer refreshed-token')
    })

    it('skips the refresh when shouldRefreshSession returns false (no cookies, no mol_auth hint)', async () => {
      const session = { userId: 'guest-u1', deviceId: 'd1', id: 'sid' }
      mockVerify.mockReturnValue(session)
      // iat 2 hours ago — old enough that an unconditional refresh WOULD fire.
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) - 7200 })
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return 'test'
      })
      const shouldRefreshSession = vi.fn().mockResolvedValue(false)
      const next = vi.fn()
      const res = makeRes()

      await verifyMiddleware({ shouldRefreshSession })(
        makeReq({ headers: { authorization: 'Bearer old-token' } }) as never,
        res as never,
        next,
      )

      // The session itself stays valid — only the re-issue is suppressed.
      expect(res.locals.session).toBe(session)
      expect(shouldRefreshSession).toHaveBeenCalledWith(session, expect.anything())
      expect(mockSign).not.toHaveBeenCalled()
      expect(res.setHeader).not.toHaveBeenCalled()
      expect(res.cookie).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalled()
    })

    it('refreshes when shouldRefreshSession returns true', async () => {
      const session = { userId: 'u1', deviceId: 'd1', id: 'sid' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) - 7200 })
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return 'test'
      })
      mockSign.mockReturnValue('refreshed-token')
      mockGet.mockReturnValue({ updateLastSeen: vi.fn().mockResolvedValue(undefined) })
      const next = vi.fn()
      const res = makeRes()

      await verifyMiddleware({ shouldRefreshSession: async () => true })(
        makeReq({ headers: { authorization: 'Bearer old-token' } }) as never,
        res as never,
        next,
      )

      expect(mockSign).toHaveBeenCalledWith(session)
      expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer refreshed-token')
    })

    it('treats a throwing shouldRefreshSession as false (fails safe, session still valid)', async () => {
      const session = { userId: 'u1', deviceId: 'd1', id: 'sid' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) - 7200 })
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return 'test'
      })
      const next = vi.fn()
      const res = makeRes()

      await verifyMiddleware({
        shouldRefreshSession: async () => {
          throw new Error('lookup failed')
        },
      })(makeReq({ headers: { authorization: 'Bearer old-token' } }) as never, res as never, next)

      expect(res.locals.session).toBe(session)
      expect(mockSign).not.toHaveBeenCalled()
      expect(res.cookie).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalled()
    })

    it('does not refresh when token is fresh', async () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      // iat just now — token is fresh
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return 'test'
      })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer fresh-token' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBe(session)
      // sign should NOT have been called (no refresh)
      expect(mockSign).not.toHaveBeenCalled()
    })

    it('handles array Authorization header (takes first)', async () => {
      const session = { userId: 'u1', deviceId: 'd1' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({
          headers: { authorization: ['Bearer first-token', 'Bearer second-token'] },
        }) as never,
        res as never,
        next,
      )

      expect(mockVerify).toHaveBeenCalledWith('first-token')
      expect(res.locals.session).toBe(session)
    })

    it('calls next() on internal error (does not crash middleware chain)', async () => {
      mockVerify.mockImplementation(() => {
        throw new TypeError('Cannot read properties of undefined')
      })
      const next = vi.fn()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer crash-token' } }) as never,
        makeRes() as never,
        next,
      )

      expect(next).toHaveBeenCalled()
    })

    it('does not set session when verify returns null', async () => {
      mockVerify.mockReturnValue(null)
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer null-token' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBeUndefined()
      expect(next).toHaveBeenCalled()
    })

    // ---------------------------------------------------------------
    // C2-1: cookie read sites must match the (env-resolved) cookie name
    // ---------------------------------------------------------------
    it('reads the __Host- prefixed token cookie in production', async () => {
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'NODE_ENV') return 'production'
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return ''
      })
      const session = { userId: 'u1', deviceId: 'd-cookie-prod' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: {}, cookies: { '__Host-token': 'prod-cookie-tok' } }) as never,
        res as never,
        next,
      )

      expect(mockVerify).toHaveBeenCalledWith('prod-cookie-tok')
      expect(res.locals.session).toBe(session)
    })

    it('reads the plain token cookie in dev/test', async () => {
      mockGetConfig.mockImplementation((key: string, defaultValue?: string) => {
        if (key === 'NODE_ENV') return 'development'
        if (key === 'JWT_REFRESH_TIME') return defaultValue ?? '30d'
        return ''
      })
      const session = { userId: 'u1', deviceId: 'd-cookie-dev' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: {}, cookies: { token: 'plain-cookie-tok' } }) as never,
        res as never,
        next,
      )

      expect(mockVerify).toHaveBeenCalledWith('plain-cookie-tok')
      expect(res.locals.session).toBe(session)
    })

    // ---------------------------------------------------------------
    // C4-1: server-side session revocation (device must still exist)
    // ---------------------------------------------------------------
    it('rejects a valid JWT whose device has been revoked (logout/remote/reset)', async () => {
      const session = { userId: 'u1', deviceId: 'd-revoked' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const mockExists = vi.fn().mockResolvedValue(false) // device row deleted
      mockGet.mockReturnValue({ exists: mockExists })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-but-revoked' } }) as never,
        res as never,
        next,
      )

      expect(mockExists).toHaveBeenCalledWith('d-revoked')
      // The signature verified, but the session is NOT exposed — logout works.
      expect(res.locals.session).toBeUndefined()
      expect(next).toHaveBeenCalled()
    })

    // The documented contract of the mount: it resolves a session or it does not, and it never
    // answers. Runs that mounted it in front of their own routes read ~120 lines of the built
    // middleware to learn this (X1 P314/P315: 19 shell reads of this package's dist in 14 runs).
    it.each([
      ['no credential', undefined, 'none'],
      ['a scheme it does not accept', 'Basic abc123', 'none'],
      ['a token that fails verification', 'Token forged', 'invalid'],
      ['a token whose device has been signed out', 'Bearer revoked', 'revoked'],
    ] as const)(
      'never answers the request for %s: no session, next() with no error',
      async (_what, header, kind) => {
        if (kind === 'invalid')
          mockVerify.mockImplementation(() => {
            throw new Error('invalid signature')
          })
        if (kind === 'revoked') {
          mockVerify.mockReturnValue({ userId: 'u1', deviceId: 'd-gone-' + String(Math.random()) })
          mockGet.mockReturnValue({ exists: vi.fn().mockResolvedValue(false) })
        }
        const next = vi.fn()
        const res = {
          ...makeRes(),
          status: vi.fn(),
          send: vi.fn(),
          json: vi.fn(),
          end: vi.fn(),
          sendStatus: vi.fn(),
        }

        await verifyMiddleware({ allowCookieSession: false })(
          makeReq(header ? { headers: { authorization: header } } : {}) as never,
          res as never,
          next,
        )

        expect(next).toHaveBeenCalledTimes(1)
        expect(next).toHaveBeenCalledWith()
        expect(res.locals.session).toBeUndefined()
        for (const answer of [res.status, res.send, res.json, res.end, res.sendStatus])
          expect(answer).not.toHaveBeenCalled()
      },
    )

    it('accepts a valid JWT whose device still exists (legitimate session)', async () => {
      const session = { userId: 'u1', deviceId: 'd-active' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const mockExists = vi.fn().mockResolvedValue(true)
      mockGet.mockReturnValue({ exists: mockExists })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-active' } }) as never,
        res as never,
        next,
      )

      expect(mockExists).toHaveBeenCalledWith('d-active')
      expect(res.locals.session).toBe(session)
      expect(next).toHaveBeenCalled()
    })

    it('fails open (keeps session) when the device lookup throws (infra error)', async () => {
      const session = { userId: 'u1', deviceId: 'd-error' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const mockExists = vi.fn().mockRejectedValue(new Error('db down'))
      mockGet.mockReturnValue({ exists: mockExists })
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-infra-err' } }) as never,
        res as never,
        next,
      )

      // A transient DB blip must not log out the whole platform.
      expect(res.locals.session).toBe(session)
      expect(mockLogger.warn).toHaveBeenCalled()
      expect(next).toHaveBeenCalled()
    })

    it('allows the session when no device bond exposes exists (backward compat)', async () => {
      const session = { userId: 'u1', deviceId: 'd-no-bond' }
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      mockGet.mockReturnValue(undefined) // device tracking not wired
      const next = vi.fn()
      const res = makeRes()

      await middleware(
        makeReq({ headers: { authorization: 'Bearer valid-no-bond' } }) as never,
        res as never,
        next,
      )

      expect(res.locals.session).toBe(session)
      expect(next).toHaveBeenCalled()
    })

    // ---------------------------------------------------------------
    // C4-1: device-exists cache eviction — in-process revocation must be
    // IMMEDIATE (no ≤10s residual window), while the per-request DB-cost
    // reduction (positive cache) is preserved for the normal path.
    // ---------------------------------------------------------------
    describe('device-exists cache eviction', () => {
      beforeEach(() => {
        // Start each test from a clean module-level cache so warmed entries
        // from earlier tests cannot leak in.
        invalidateAllDeviceExistsCache()
      })

      it('serves a warmed positive entry from cache without re-querying the DB (cost reduction preserved)', async () => {
        const session = { userId: 'u1', deviceId: 'd-cache-warm' }
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        const mockExists = vi.fn().mockResolvedValue(true)
        mockGet.mockReturnValue({ exists: mockExists })
        const next = vi.fn()

        const res1 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res1 as never,
          next,
        )
        expect(res1.locals.session).toBe(session)
        expect(mockExists).toHaveBeenCalledTimes(1)

        // A second request within the TTL is served from cache — no extra DB hit.
        const res2 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res2 as never,
          next,
        )
        expect(res2.locals.session).toBe(session)
        expect(mockExists).toHaveBeenCalledTimes(1)
      })

      it('without eviction a warmed entry keeps authenticating within the TTL (the external-delete window this documents)', async () => {
        // EXTERNAL (other-process) deletes cannot evict THIS process's cache, so
        // a positive entry warmed here keeps authenticating until the TTL. This
        // is the honest ≤10s window; in-process paths MUST evict (next test).
        const session = { userId: 'u1', deviceId: 'd-window' }
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        const mockExists = vi.fn().mockResolvedValue(true)
        mockGet.mockReturnValue({ exists: mockExists })
        const next = vi.fn()

        const res1 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res1 as never,
          next,
        )
        expect(res1.locals.session).toBe(session)

        // Device deleted by another process; cache NOT evicted here.
        mockExists.mockResolvedValue(false)
        const res2 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res2 as never,
          next,
        )
        // Still served from the warm cache; DB not re-consulted within the TTL.
        expect(res2.locals.session).toBe(session)
        expect(mockExists).toHaveBeenCalledTimes(1)
      })

      it('invalidateDeviceExistsCache makes a single-device revocation effective on the very next request', async () => {
        const session = { userId: 'u1', deviceId: 'd-single-rev' }
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        const mockExists = vi.fn().mockResolvedValue(true)
        mockGet.mockReturnValue({ exists: mockExists })
        const next = vi.fn()

        // Warm the positive cache (a request the legitimate user made earlier).
        const res1 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res1 as never,
          next,
        )
        expect(res1.locals.session).toBe(session)

        // Device row deleted (e.g. logout) AND the in-process cache evicted.
        mockExists.mockResolvedValue(false)
        invalidateDeviceExistsCache('d-single-rev')

        // The next request re-checks the DB and is rejected immediately.
        const res2 = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          res2 as never,
          next,
        )
        expect(mockExists).toHaveBeenLastCalledWith('d-single-rev')
        expect(res2.locals.session).toBeUndefined()
      })

      it('invalidateAllDeviceExistsCache makes a bulk revocation (password change/reset, account delete) effective immediately', async () => {
        const sessionA = { userId: 'u1', deviceId: 'd-bulk-a' }
        const sessionB = { userId: 'u1', deviceId: 'd-bulk-b' }
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        const mockExists = vi.fn().mockResolvedValue(true)
        mockGet.mockReturnValue({ exists: mockExists })
        const next = vi.fn()

        // Warm both of the user's devices.
        mockVerify.mockReturnValue(sessionA)
        await middleware(
          makeReq({ headers: { authorization: 'Bearer a' } }) as never,
          makeRes() as never,
          next,
        )
        mockVerify.mockReturnValue(sessionB)
        await middleware(
          makeReq({ headers: { authorization: 'Bearer b' } }) as never,
          makeRes() as never,
          next,
        )

        // Bulk delete (deleteByUserId) wipes the rows; the handler clears the cache.
        mockExists.mockResolvedValue(false)
        invalidateAllDeviceExistsCache()

        // Both copies of the token are now rejected on their next request.
        mockVerify.mockReturnValue(sessionA)
        const resA = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer a' } }) as never,
          resA as never,
          next,
        )
        expect(resA.locals.session).toBeUndefined()

        mockVerify.mockReturnValue(sessionB)
        const resB = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer b' } }) as never,
          resB as never,
          next,
        )
        expect(resB.locals.session).toBeUndefined()
      })

      it('a device service that announces revocations evicts the cache itself (OLD MUSTFAIL)', async () => {
        // Harness eval, 2026-11-25: DELETE /devices/:id and logout left the revoked token working
        // for the cache's 10 s on this process.
        const session = { userId: 'u1', deviceId: 'd-announced' }
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        let announce: ((deviceId: string | null) => void) | undefined
        const mockExists = vi.fn().mockResolvedValue(true)
        mockGet.mockReturnValue({
          exists: mockExists,
          onRevoked: (listener: (deviceId: string | null) => void) => {
            announce = listener
            return () => {}
          },
        })
        const next = vi.fn()
        const request = async (): Promise<unknown> => {
          const res = makeRes()
          await middleware(
            makeReq({ headers: { authorization: 'Bearer t' } }) as never,
            res as never,
            next,
          )
          return res.locals.session
        }

        expect(await request()).toBe(session)
        expect(announce).toBeTypeOf('function')
        mockExists.mockResolvedValue(false)
        announce!('d-announced')
        expect(await request()).toBeUndefined()

        // Several at once (a password reset): null evicts every entry.
        mockExists.mockResolvedValue(true)
        expect(await request()).toBe(session)
        mockExists.mockResolvedValue(false)
        announce!(null)
        expect(await request()).toBeUndefined()
      })

      it('logout refuses the token on the very next request (OLD MUSTFAIL)', async () => {
        const { logout } = await import('../handlers/logout.js')
        const session = { userId: 'u1', deviceId: 'd-logout' }
        mockVerify.mockReturnValue(session)
        mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
        const mockExists = vi.fn().mockResolvedValue(true)
        const mockDelete = vi.fn(async () => {
          mockExists.mockResolvedValue(false)
        })
        // A device service without onRevoked: logout itself must evict.
        mockGet.mockReturnValue({ exists: mockExists, delete: mockDelete })
        const next = vi.fn()

        const warm = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          warm as never,
          next,
        )
        expect(warm.locals.session).toBe(session)

        const out = makeRes()
        out.locals.session = session
        expect(await logout()(makeReq() as never, out as never)).toMatchObject({ statusCode: 200 })
        expect(mockDelete).toHaveBeenCalledWith('d-logout')

        const after = makeRes()
        await middleware(
          makeReq({ headers: { authorization: 'Bearer t' } }) as never,
          after as never,
          next,
        )
        expect(after.locals.session).toBeUndefined()
      })
    })
  })
})

describe('authorization — configurable Authorization scheme (RealWorld-style token API)', () => {
  const session = { userId: 'u1', deviceId: 'd1' }

  beforeEach(() => {
    vi.clearAllMocks()
    // clearAllMocks keeps implementations, and the device-cache tests above leave
    // `get('device')` returning an `exists` that refuses — reset every mock this
    // block sets so no stale return value can reject the session.
    mockGet.mockReset()
    mockVerify.mockReset()
    mockDecode.mockReset()
    mockSign.mockReset()
    delete process.env.AUTH_SCHEME
  })

  afterEach(() => {
    delete process.env.AUTH_SCHEME
  })

  it('defaults to Bearer when nothing configures a scheme', () => {
    expect(getConfiguredAuthScheme()).toBe(DEFAULT_AUTH_SCHEME)
    expect(DEFAULT_AUTH_SCHEME).toBe('Bearer')
  })

  it.each(['Token', 'tOkEn', 'ServiceKey'])(
    '%s defaults to header-only sessions',
    async (scheme) => {
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const middleware = verifyMiddleware({ scheme })
      const request = makeReq({ cookies: { token: 'valid-cookie' } })
      const anonymous = makeRes()
      await middleware(request as never, anonymous as never, vi.fn())
      // The caller's protected route now returns 401 even with a warm cookie jar.
      expect(anonymous.locals.session ? 200 : 401).toBe(401)
      expect(mockVerify).not.toHaveBeenCalled()

      const signedIn = makeRes()
      await middleware(makeReq() as never, signedIn as never, vi.fn())
      mockSign.mockReturnValue('header-token')
      set(makeReq() as never, signedIn as never, session as never)
      expect(signedIn.setHeader).toHaveBeenCalledWith('Authorization', `${scheme} header-token`)
      expect(signedIn.cookie).not.toHaveBeenCalled()

      const authenticated = makeRes()
      await middleware(
        makeReq({ headers: { authorization: `${scheme} header-token` } }) as never,
        authenticated as never,
        vi.fn(),
      )
      expect(authenticated.locals.session).toBe(session)
    },
  )

  it('applies AUTH_SCHEME to every mount and direct sign-in cookie writes', async () => {
    process.env.AUTH_SCHEME = 'Token'
    mockVerify.mockReturnValue(session)
    const res = makeRes()
    await verifyMiddleware()(
      makeReq({ cookies: { token: 'valid-cookie' } }) as never,
      res as never,
      vi.fn(),
    )
    expect(res.locals.session).toBeUndefined()
    expect(res.locals[ALLOW_COOKIE_SESSION_LOCALS_KEY]).toBe(false)
    mockSign.mockReturnValue('header-token')
    const direct = makeRes()
    set(makeReq() as never, direct as never, session as never)
    expect(direct.cookie).not.toHaveBeenCalled()
    expect(direct.setHeader).toHaveBeenCalledWith('Authorization', 'Token header-token')
  })

  it('keeps headerless GET and PUT anonymous after sign-in in an HTTP cookie jar', async () => {
    process.env.AUTH_SCHEME = 'Token'
    mockVerify.mockReturnValue(session)
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
    mockSign.mockReturnValue('header-token')
    const middleware = verifyMiddleware()
    const server = createServer(async (request, response) => {
      const req = makeReq({
        headers: request.headers,
        cookies: request.headers.cookie ? { token: 'header-token' } : {},
      })
      const res = makeRes()
      await middleware(req as never, res as never, vi.fn())
      if (request.url === '/login') {
        set(req as never, res as never, session as never)
        response.setHeader('Authorization', res.setHeader.mock.calls[0][1])
        if (res.cookie.mock.calls.length) response.setHeader('Set-Cookie', 'token=header-token')
        response.end('signed in')
      } else {
        response.statusCode = res.locals.session ? 200 : 401
        response.end('account')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind')
    const origin = `http://127.0.0.1:${address.port}`
    try {
      const login = await fetch(`${origin}/login`, { method: 'POST' })
      expect(login.headers.get('authorization')).toBe('Token header-token')
      // Include a pre-existing jar too: the read side must not accept an old cookie.
      const anonymousStatuses: number[] = []
      const authenticatedStatuses: number[] = []
      for (const method of ['GET', 'PUT']) {
        const anonymous = await fetch(`${origin}/account`, {
          method,
          headers: { cookie: 'token=header-token' },
        })
        anonymousStatuses.push(anonymous.status)
        const authenticated = await fetch(`${origin}/account`, {
          method,
          headers: { authorization: 'Token header-token' },
        })
        authenticatedStatuses.push(authenticated.status)
      }
      expect(anonymousStatuses).toEqual([401, 401])
      expect(authenticatedStatuses).toEqual([200, 200])
      expect(login.headers.get('set-cookie')).toBeNull()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it.each(['Bearer', 'Token'])(
    'preserves explicit cookie opt-in for %s browser apps',
    async (scheme) => {
      mockVerify.mockReturnValue(session)
      mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
      const res = makeRes()
      await verifyMiddleware({ scheme, allowCookieSession: true })(
        makeReq({ cookies: { token: 'browser-session' } }) as never,
        res as never,
        vi.fn(),
      )
      expect(res.locals.session).toBe(session)
      mockSign.mockReturnValue('browser-session')
      set(makeReq() as never, res as never, session as never)
      expect(res.cookie).toHaveBeenCalled()
    },
  )

  it('labels the sign-in Authorization header with the mount’s scheme', async () => {
    mockSign.mockReturnValue('jwt-token-xyz')
    const res = makeRes()

    await verifyMiddleware({ scheme: 'Token', allowCookieSession: false })(
      makeReq() as never,
      res as never,
      vi.fn(),
    )
    set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

    expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Token jwt-token-xyz')
  })

  it('labels the header from AUTH_SCHEME for a set() call outside a mount', () => {
    process.env.AUTH_SCHEME = 'Token'
    mockSign.mockReturnValue('jwt-token-xyz')
    const res = makeRes()

    set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

    expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Token jwt-token-xyz')
  })

  it('falls back to Bearer and warns when AUTH_SCHEME is not a valid scheme', () => {
    // A header-injection-shaped value must never reach the response header.
    process.env.AUTH_SCHEME = 'Bearer\r\nX-Injected: 1'
    mockSign.mockReturnValue('jwt-token-xyz')
    const res = makeRes()

    set(makeReq() as never, res as never, { userId: 'u1', deviceId: 'd1', id: 'sid' } as never)

    expect(res.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer jwt-token-xyz')
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('not a valid Authorization scheme'),
    )
  })

  it('accepts the configured scheme on the request and records the raw token', async () => {
    mockVerify.mockReturnValue(session)
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
    const res = makeRes()

    await verifyMiddleware({ scheme: 'Token' })(
      makeReq({ headers: { authorization: 'Token header-token' } }) as never,
      res as never,
      vi.fn(),
    )

    expect(mockVerify).toHaveBeenCalledWith('header-token')
    expect(res.locals.session).toBe(session)
    expect(res.locals[AUTH_SCHEME_LOCALS_KEY]).toBe('Token')
    expect(res.locals[AUTH_TOKEN_LOCALS_KEY]).toBe('header-token')
  })

  it('accepts a custom scheme name too, and still accepts Bearer', async () => {
    mockVerify.mockReturnValue(session)
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
    const custom = verifyMiddleware({ scheme: 'JWT' })

    const customRes = makeRes()
    await custom(
      makeReq({ headers: { authorization: 'JWT abc' } }) as never,
      customRes as never,
      vi.fn(),
    )
    expect(mockVerify).toHaveBeenCalledWith('abc')
    expect(customRes.locals.session).toBe(session)

    const bearerRes = makeRes()
    await custom(
      makeReq({ headers: { authorization: 'Bearer abc' } }) as never,
      bearerRes as never,
      vi.fn(),
    )
    expect(mockVerify).toHaveBeenLastCalledWith('abc')
    expect(bearerRes.locals.session).toBe(session)
  })

  it('AUTH_SCHEME makes every mount accept that scheme without an option', async () => {
    process.env.AUTH_SCHEME = 'Token'
    mockVerify.mockReturnValue(session)
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
    const res = makeRes()

    await verifyMiddleware()(
      makeReq({ headers: { authorization: 'Token abc' } }) as never,
      res as never,
      vi.fn(),
    )

    expect(mockVerify).toHaveBeenCalledWith('abc')
    expect(res.locals[AUTH_SCHEME_LOCALS_KEY]).toBe('Token')
  })

  it('does NOT record the token when the session came from the httpOnly cookie', async () => {
    // readSelf echoes the token as `accessToken`; a cookie-resolved session must not
    // hand JavaScript the token the httpOnly cookie exists to hide.
    mockVerify.mockReturnValue(session)
    mockDecode.mockReturnValue({ iat: Math.floor(Date.now() / 1000) })
    const res = makeRes()

    await verifyMiddleware()(
      { ...makeReq({ headers: {} }), cookies: { token: 'cookie-token' } } as never,
      res as never,
      vi.fn(),
    )

    expect(res.locals.session).toBe(session)
    expect(res.locals[AUTH_TOKEN_LOCALS_KEY]).toBeUndefined()
  })

  it('rejects a scheme this app neither configured nor accepts', async () => {
    mockVerify.mockReturnValue(session)
    const res = makeRes()

    await verifyMiddleware({ scheme: 'Token' })(
      makeReq({ headers: { authorization: 'Basic abc' } }) as never,
      res as never,
      vi.fn(),
    )

    expect(mockVerify).not.toHaveBeenCalled()
    expect(res.locals.session).toBeUndefined()
  })
})
