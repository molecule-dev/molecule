/**
 * The route helpers resource packages use in their own routes: the session's user id, the 401
 * without one, a route parameter as a string, and the `:id` schema. Eleven resources imported
 * them from the app's Express bond bundle, which made every app that added one of those resources
 * install the 45 providers that bundle wires.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

import type { MoleculeRequest, MoleculeResponse } from '../http-types.js'
import {
  authenticateResourceRoute,
  getParamId,
  getUserId,
  idParamSchema,
  queryLimit,
  queryOffset,
  queryString,
  requireUser,
  sendError,
  sendForbidden,
  sendNotFound,
  sendServerError,
  sendUnauthorized,
  sendValidationError,
} from '../route-helpers.js'

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: (_key: string, _values: unknown, options?: { defaultValue?: string }) =>
    options?.defaultValue ?? '',
}))

/** A response with the given locals that records its status and JSON body. */
function response(locals: Record<string, unknown> = {}): MoleculeResponse & {
  sent: { status?: number; body?: unknown }
} {
  const sent: { status?: number; body?: unknown } = {}
  const res = {
    sent,
    locals,
    status(code: number) {
      sent.status = code
      return res
    },
    json(body: unknown) {
      sent.body = body
    },
  }
  return res as unknown as MoleculeResponse & { sent: typeof sent }
}

const request = (params: Record<string, unknown>): MoleculeRequest =>
  ({ params, body: {}, query: {}, headers: {} }) as MoleculeRequest

describe('getUserId', () => {
  it('reads the session the auth middleware set', () => {
    expect(getUserId(response({ session: { userId: 'u1' } }))).toBe('u1')
  })

  it('gives null without a session', () => {
    expect(getUserId(response())).toBeNull()
    expect(getUserId(response({ session: {} }))).toBeNull()
  })
})

describe('requireUser', () => {
  it('gives the user id and sends nothing when signed in', () => {
    const res = response({ session: { userId: 'u1' } })
    expect(requireUser(res)).toBe('u1')
    expect(res.sent).toEqual({})
  })

  it('answers 401 and gives null without a session', () => {
    const res = response()
    expect(requireUser(res)).toBeNull()
    expect(res.sent).toEqual({ status: 401, body: { error: 'Unauthorized.' } })
  })
})

describe('authenticateResourceRoute', () => {
  it('only advances the middleware chain when the session identifies a user', async () => {
    const next = vi.fn()
    const anonymous = response()
    const authenticated = response({ session: { userId: 'trusted' } })
    await authenticateResourceRoute(request({}), anonymous, next)
    expect(anonymous.sent.status).toBe(401)
    expect(next).not.toHaveBeenCalled()
    await authenticateResourceRoute(request({}), authenticated, next)
    expect(authenticated.sent).toEqual({})
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('getParamId', () => {
  it('reads the id parameter, and another by name', () => {
    expect(getParamId(request({ id: 'a' }))).toBe('a')
    expect(getParamId(request({ slug: 'b' }), 'slug')).toBe('b')
  })

  it('takes the first value of a repeated parameter', () => {
    expect(getParamId(request({ id: ['a', 'b'] }))).toBe('a')
  })
})

describe('idParamSchema', () => {
  it('accepts any non-empty id, not only a UUID', () => {
    expect(idParamSchema.parse({ id: 'task-1' })).toEqual({ id: 'task-1' })
    expect(() => idParamSchema.parse({ id: '' })).toThrow()
  })
})

describe('query and response helpers', () => {
  it('parses trimmed strings, bounded limits, and non-negative offsets', () => {
    expect(queryString('  hello  ')).toBe('hello')
    expect(queryString('   ')).toBeUndefined()
    expect(queryString(123)).toBeUndefined()

    expect(queryLimit('25')).toBe(25)
    expect(queryLimit('500')).toBe(100)
    expect(queryLimit('0')).toBe(1)
    expect(queryLimit('-5')).toBe(1)
    expect(queryLimit('abc')).toBeUndefined()

    expect(queryOffset('10')).toBe(10)
    expect(queryOffset('-4')).toBe(0)
    expect(queryOffset(undefined)).toBeUndefined()
  })

  it('writes consistent translated JSON errors and validation bodies', () => {
    const r1 = response()
    sendUnauthorized(r1)
    expect(r1.sent).toEqual({
      status: 401,
      body: { error: 'Unauthorized.', errorKey: 'resource.error.unauthorized' },
    })

    const r2 = response()
    sendNotFound(r2, 'article.error.notFound', 'Article not found')
    expect(r2.sent).toEqual({
      status: 404,
      body: { error: 'Article not found', errorKey: 'article.error.notFound' },
    })

    const r3 = response()
    sendForbidden(r3)
    expect(r3.sent).toEqual({
      status: 403,
      body: { error: 'Forbidden.', errorKey: 'resource.error.forbidden' },
    })

    const r4 = response()
    sendValidationError(r4, 'test.invalid', [{ path: ['body'], message: 'Required' }])
    expect(r4.sent).toEqual({
      status: 400,
      body: { error: 'body: Required', errorKey: 'test.invalid' },
    })

    const r5 = response()
    sendError(r5, 429, 'rateLimit.error.tooManyRequests', 'Too many requests')
    expect(r5.sent).toEqual({
      status: 429,
      body: { error: 'Too many requests', errorKey: 'rateLimit.error.tooManyRequests' },
    })

    const r6 = response()
    sendServerError(r6, 'test.failed', 'Failed', new Error('boom'))
    expect(r6.sent).toEqual({
      status: 500,
      body: { error: 'Failed', errorKey: 'test.failed' },
    })
  })
})
