import type { Server } from 'node:http'

import express, { type ErrorRequestHandler, Router } from 'express'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { consume, hasProvider } from '@molecule/api-rate-limit'
import { createRequestHandler, type MoleculeRequestHandler } from '@molecule/api-resource'

import { createRequestHandlerMap, routes } from '../index.js'
import * as featureRouters from '../scaffold-router.js'
import router from '../scaffold-router.js'

vi.mock('@molecule/api-resource-user', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...(await import('../index.js')),
}))

vi.mock('@molecule/api-rate-limit', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasProvider: vi.fn(() => false),
  configure: vi.fn(),
  consume: vi.fn(),
}))

let server: Server
let origin: string

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, res, next) => {
    const userId = req.get('X-Test-User')
    if (userId) res.locals.session = { userId }
    next()
  })
  const factoryRouter = Router()
  const map: Record<string, MoleculeRequestHandler | undefined> = {
    ...createRequestHandlerMap(createRequestHandler),
  }
  for (const route of routes) {
    const chain = [...route.middlewares, route.handler].map((name) => {
      const handler = map[name]
      if (!handler)
        throw new Error(`routes names ${name}, which createRequestHandlerMap does not return`)
      return handler
    })
    factoryRouter[route.method](route.path, ...chain)
  }
  app.use('/factory', factoryRouter)
  const features = Object.entries(featureRouters)
    .filter(([name]) => name !== 'default')
    .map(([, featureRouter]) => featureRouter as Router)
  app.use('/editable', router, ...features)
  app.use('/core', router)
  app.use(((error, _req, res, next) => {
    if (typeof error === 'string' && error.startsWith('Unauthorized')) {
      res.status(401).send(error)
      return
    }
    next(error)
  }) satisfies ErrorRequestHandler)
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected an HTTP listener')
  origin = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('editable user router', () => {
  it.each([
    { method: 'POST', path: '/users', body: { user: { username: 'writer' } }, status: 400 },
    {
      method: 'POST',
      path: '/users/log-in',
      body: { user: { email: 'writer@example.test' } },
      status: 403,
    },
    { method: 'GET', path: '/users/me', status: 401 },
    { method: 'PATCH', path: '/users/example', body: {}, status: 401 },
    { method: 'GET', path: '/users/example/verify-payment/stripe', status: 401 },
  ])('preserves $method $path status and body', async ({ method, path, body, status }) => {
    const init = {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
    const [factory, editable] = await Promise.all([
      fetch(`${origin}/factory${path}`, init),
      fetch(`${origin}/editable${path}`, init),
    ])
    expect(factory.status).toBe(status)
    expect(editable.status).toBe(status)
    expect(await editable.text()).toEqual(await factory.text())
  })

  it('rate-limits POST /users signup in both the route manifest and scaffold router', () => {
    const signupRoute = routes.find((route) => route.method === 'post' && route.path === '/users')
    expect(signupRoute?.middlewares).toContain('rateLimitAuth')
    const layer = router.stack.find(
      (entry) =>
        entry.route?.path === '/users' &&
        (entry.route as unknown as { methods: Record<string, boolean> }).methods.post,
    )
    // Middleware + handler = at least 2 handlers in the route stack.
    expect(layer?.route?.stack.length).toBeGreaterThanOrEqual(2)
  })

  it.each(['factory', 'editable'])(
    'throttles credential changes on the %s router',
    async (mount) => {
      const limiter = vi.mocked(consume)
      vi.mocked(hasProvider).mockReturnValue(true)
      limiter.mockResolvedValue({
        allowed: false,
        remaining: 0,
        total: 10,
        resetAt: new Date(),
        retryAfter: 30,
      })
      const patch = (path: string, body: unknown) =>
        fetch(`${origin}/${mount}/users/${path}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Test-User': 'owner' },
          body: JSON.stringify(body),
        })

      try {
        expect((await patch('someone-else/password', {})).status).toBe(401)
        expect(limiter).not.toHaveBeenCalled()
        expect((await patch('me', {})).status).toBe(400)
        expect(limiter).not.toHaveBeenCalled()

        const password = await patch('me/password', { email: 'untrusted@example.test' })
        expect(password.status).toBe(429)
        expect(password.headers.get('Retry-After')).toBe('30')
        expect(limiter).toHaveBeenCalledWith(
          'auth:credential-change:acct:owner',
          1,
          expect.objectContaining({ windowMs: expect.any(Number), max: expect.any(Number) }),
        )
        expect(limiter).not.toHaveBeenCalledWith(
          expect.stringContaining('untrusted'),
          expect.anything(),
          expect.anything(),
        )

        limiter.mockClear()
        expect((await patch('owner', { email: null })).status).toBe(429)
        expect(limiter).toHaveBeenCalledWith(
          'auth:credential-change:acct:owner',
          1,
          expect.objectContaining({ windowMs: expect.any(Number), max: expect.any(Number) }),
        )

        for (const [method, path] of [
          ['PATCH', 'plan'],
          ['GET', 'verify-payment/stripe'],
          ['POST', 'verify-payment/stripe'],
          ['POST', 'billing-portal/stripe'],
        ]) {
          limiter.mockClear()
          const response = await fetch(`${origin}/${mount}/users/owner/${path}`, {
            method,
            headers: { 'X-Test-User': 'owner' },
          })
          expect(response.status).toBe(429)
          expect(limiter).toHaveBeenCalledWith(
            'auth:billing:acct:owner',
            1,
            expect.objectContaining({ windowMs: expect.any(Number), max: expect.any(Number) }),
          )
        }
      } finally {
        vi.mocked(hasProvider).mockReturnValue(false)
        limiter.mockReset()
      }
    },
  )

  it('keeps provider routes out of the base router', async () => {
    const response = await fetch(`${origin}/core/users/example/verify-payment/stripe`)
    expect(response.status).toBe(404)
  })

  // A route marked `optional: <feature>` needs a package the stack may not have (an email
  // transport sends the reset link, a two-factor provider checks the code, payments owns the
  // plan). The scaffold mounts `<feature>Router` only when a package with that feature is in the
  // stack, so the base router must not serve it: without an email transport, forgot-password
  // answered 501 on every request of an app that offered the page.
  it.each(routes.filter((route) => route.optional))(
    'serves $method $path (optional: $optional) from its feature router only',
    ({ method, path, optional }) => {
      const served = (candidate: Router): boolean =>
        candidate.stack.some(
          (layer) =>
            layer.route?.path === path &&
            (layer.route as unknown as { methods: Record<string, boolean> }).methods[method],
        )
      const feature = String(optional).replace(/-(\w)/g, (_match, letter: string) =>
        letter.toUpperCase(),
      )
      const exportsMap: Record<string, unknown> = { ...featureRouters }
      const featureRouter = exportsMap[`${feature}Router`]
      expect(featureRouter, `scaffold-router.ts exports no ${feature}Router`).toBeDefined()
      expect(served(featureRouter as Router)).toBe(true)
      expect(served(router)).toBe(false)
    },
  )
})
