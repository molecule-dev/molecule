import { afterEach, describe, expect, it, vi } from 'vitest'

import { bond, unbondSingleton } from '@molecule/api-bond'

import type { MoleculeRequest, MoleculeResponse } from '../http-types.js'
import { getUserId } from '../route-helpers.js'
import { rateLimitResourceRoute } from '../route-rate-limit.js'

const request: MoleculeRequest = {
  ip: '192.0.2.1',
  body: {},
  params: {},
  query: {},
  headers: { 'x-forwarded-for': '192.0.2.2' },
}

function response(locals: MoleculeResponse['locals'] = {}) {
  const res = {
    locals,
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    setHeader: vi.fn(),
  }
  return { res, response: res as unknown as MoleculeResponse }
}

describe('rateLimitResourceRoute', () => {
  afterEach(() => {
    unbondSingleton('rate-limit')
  })

  it('lets an allowed request proceed and rejects an exhausted route bucket', async () => {
    const available = { total: 1, remaining: 0, resetAt: new Date(5000) }
    const consume = vi
      .fn()
      .mockResolvedValueOnce({ ...available, allowed: true })
      .mockResolvedValueOnce({ ...available, allowed: false, retryAfter: 3 })
    bond('rate-limit', { consume })
    const middleware = rateLimitResourceRoute('test:public')
    const first = response()
    const second = response()
    const next = vi.fn()

    await middleware(request, first.response, next)
    await middleware(request, second.response, next)

    expect(consume).toHaveBeenNthCalledWith(1, 'resource:test:public:ip:192.0.2.1')
    expect(consume).toHaveBeenNthCalledWith(2, 'resource:test:public:ip:192.0.2.1')
    expect(next).toHaveBeenCalledTimes(1)
    expect(first.res.status).not.toHaveBeenCalled()
    expect(second.res.setHeader).toHaveBeenCalledWith('Retry-After', '3')
    expect(second.res.status).toHaveBeenCalledWith(429)
    expect(second.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ errorKey: 'rateLimit.error.tooManyRequests' }),
    )
  })

  it('isolates routes and uses the authenticated actor instead of a request value', async () => {
    const consume = vi.fn().mockResolvedValue({
      allowed: true,
      total: 4,
      remaining: 3,
      resetAt: new Date(5000),
    })
    bond('rate-limit', { consume })
    const { response: res } = response({ session: { userId: 'session-user' } })
    const next = vi.fn()

    await rateLimitResourceRoute('test:create', getUserId)(request, res, next)
    await rateLimitResourceRoute('test:accept', getUserId)(request, res, next)
    await rateLimitResourceRoute('test:accept', getUserId)(
      { ...request, ip: undefined },
      response().response,
      next,
    )

    expect(consume.mock.calls).toEqual([
      ['resource:test:create:actor:session-user'],
      ['resource:test:accept:actor:session-user'],
      ['resource:test:accept:ip:unknown'],
    ])
    expect(next).toHaveBeenCalledTimes(3)
  })

  it('forwards optional per-route windowMs, max, and cost overrides to limiter.consume', async () => {
    const consume = vi.fn().mockResolvedValue({
      allowed: true,
      total: 600,
      remaining: 598,
      resetAt: new Date(60_000),
    })
    bond('rate-limit', { consume })
    const { response: res } = response({ session: { userId: 'u1' } })
    const next = vi.fn()

    await rateLimitResourceRoute('mail:write', getUserId, {
      windowMs: 60_000,
      max: 600,
      cost: 2,
    })(request, res, next)

    expect(consume).toHaveBeenCalledWith('resource:mail:write:actor:u1', 2, {
      windowMs: 60_000,
      max: 600,
    })
    expect(next).toHaveBeenCalledTimes(1)
  })
})
