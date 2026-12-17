import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, isBonded, reset } from '@molecule/api-bond'
import { get as configGet, getProvider as getConfig } from '@molecule/api-config'
import { hasPool, hasStore } from '@molecule/api-database'
import { getTransport } from '@molecule/api-emails'
import { provider as captureEmails } from '@molecule/api-emails-capture'
import { sign, verify } from '@molecule/api-jwt/session.js'
import { getBodyParser, getJsonParserFactory } from '@molecule/api-middleware-body-parser'
import {
  jsonParserFactory,
  provider as bodyParser,
} from '@molecule/api-middleware-body-parser-hono'
import { getCookieParser, getCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-hono'
import { getCors, getCorsFactory } from '@molecule/api-middleware-cors'
import { corsFactory } from '@molecule/api-middleware-cors-hono'
import { compare, getProvider as getPassword, hash } from '@molecule/api-password'
import { provider as scrypt } from '@molecule/api-password-scrypt'
import { getProvider as getRateLimit } from '@molecule/api-rate-limit'
import { provider as memoryRateLimit } from '@molecule/api-rate-limit-memory'
import type { MoleculeRequestHandler } from '@molecule/api-resource'
import { deviceService } from '@molecule/api-resource-device'
import { createServer } from '@molecule/api-server-default-hono'

import { type DefaultResourceRouter, mountDefaultRoutes, setupDefaultBonds } from '../index.js'

const JWT_SECRET = 'a'.repeat(32)
const SESSION_SECRET = 'b'.repeat(32)
const APP_ORIGIN = 'https://app.example.test'
const env = { JWT_HMAC_SECRET: JWT_SECRET, SESSION_SECRET, APP_ORIGIN, NODE_ENV: 'test' }

const WIRED = [
  'config',
  'jwt',
  'password',
  'rate-limit',
  'email',
  'device',
  'middleware:body-parser',
  'middleware:body-parser:json-factory',
  'middleware:cookie-parser',
  'middleware:cookie-parser:factory',
  'middleware:cors',
  'middleware:cors:factory',
]

beforeEach(() => {
  vi.resetAllMocks()
  reset()
})

describe('@molecule/api-bonds-default-hono setupDefaultBonds', () => {
  it('starts each test with nothing bonded', () => {
    for (const type of WIRED) expect(isBonded(type)).toBe(false)
  })

  it('bonds every default provider', () => {
    setupDefaultBonds({ env })

    for (const type of WIRED) expect(isBonded(type)).toBe(true)
    expect(getPassword()).toBe(scrypt)
    expect(getRateLimit()).toBe(memoryRateLimit)
    expect(getTransport()).toBe(captureEmails)
    expect(bondGet('device')).toBe(deviceService)
    expect(getBodyParser()).toBe(bodyParser)
    expect(getJsonParserFactory()).toBe(jsonParserFactory)
    expect(getCookieParserFactory()).toBe(cookieParserFactory)
    expect(getCorsFactory()).toBe(corsFactory)
    expect(getCookieParser()).toEqual(expect.any(Function))
    expect(getCors()).toEqual(expect.any(Function))
  })

  it('leaves the database unbonded when no pool and store are given', () => {
    setupDefaultBonds({ env })

    expect(hasPool()).toBe(false)
    expect(hasStore()).toBe(false)
  })

  it('exposes the environment as configuration without sharing the caller object', () => {
    const source = { ...env }
    setupDefaultBonds({ env: source })

    expect(configGet('APP_ORIGIN')).toBe(APP_ORIGIN)
    expect(configGet('MISSING', 'fallback')).toBe('fallback')
    getConfig().set?.('APP_ORIGIN', 'https://changed.example.test')
    expect(source.APP_ORIGIN).toBe(APP_ORIGIN)
  })

  it('prefers a supplied email transport and rate limiter', () => {
    const email = { sendMail: vi.fn() }
    const rateLimit = { ...memoryRateLimit }

    setupDefaultBonds({ env, email, rateLimit })

    expect(getTransport()).toBe(email)
    expect(getRateLimit()).toBe(rateLimit)
  })

  it('signs and verifies sessions with the HMAC secret', async () => {
    setupDefaultBonds({ env })
    const token = await sign({ id: 'user-1' })

    await expect(verify(token)).resolves.toMatchObject({ id: 'user-1' })
    expect(token.split('.')).toHaveLength(3)

    reset()
    setupDefaultBonds({ env: { ...env, JWT_HMAC_SECRET: 'c'.repeat(32) } })
    await expect(verify(token)).rejects.toThrow()
  })

  it('hashes passwords with scrypt', async () => {
    setupDefaultBonds({ env })
    const passwordHash = await hash('correct horse battery staple')

    expect(passwordHash.startsWith('$scrypt$')).toBe(true)
    await expect(compare('correct horse battery staple', passwordHash)).resolves.toBe(true)
    await expect(compare('wrong password', passwordHash)).resolves.toBe(false)
  })

  it.each([
    ['no JWT secret', { env: {} }, 'JWT_HMAC_SECRET is required for the Hono API.'],
    [
      'an empty JWT secret',
      { env: { JWT_HMAC_SECRET: '' } },
      'JWT_HMAC_SECRET is required for the Hono API.',
    ],
    [
      'a JWT secret under 32 bytes',
      { env: { JWT_HMAC_SECRET: 'short' } },
      'JWT signing requires a secret of at least 32 bytes.',
    ],
    [
      'an empty session secret',
      { env: { ...env, SESSION_SECRET: '' } },
      'Cookie signing secrets must be nonempty.',
    ],
  ])('refuses %s and bonds nothing', (_label, options, message) => {
    expect(() => setupDefaultBonds(options)).toThrow(message)
    for (const type of WIRED) expect(isBonded(type)).toBe(false)
  })
})

describe('@molecule/api-bonds-default-hono mountDefaultRoutes', () => {
  it('resolves the session first, then registers the user and device routes', () => {
    const calls: string[] = []
    const record =
      (method: string) =>
      (path: string, ...handlers: MoleculeRequestHandler[]) => {
        expect(handlers.length).toBeGreaterThan(0)
        for (const handler of handlers) expect(handler).toEqual(expect.any(Function))
        calls.push(`${method} ${path}`)
      }
    const router: DefaultResourceRouter = {
      use: (...handlers) => {
        expect(handlers).toHaveLength(1)
        calls.push('use')
      },
      get: record('GET'),
      post: record('POST'),
      put: record('PUT'),
      patch: record('PATCH'),
      delete: record('DELETE'),
    }

    mountDefaultRoutes(router)

    expect(calls[0]).toBe('use')
    expect(calls.filter((call) => call === 'use')).toHaveLength(1)
    expect(calls).toEqual(
      expect.arrayContaining([
        'GET /devices',
        'GET /devices/:id',
        'PATCH /devices/:id',
        'DELETE /devices/:id',
        'POST /users',
        'POST /users/log-in',
        'POST /users/forgot-password',
        'GET /users/:id',
        'PATCH /users/:id',
        'DELETE /users/:id',
        'PATCH /users/:id/password',
        'PATCH /users/:id/plan',
      ]),
    )
    expect(new Set(calls).size).toBe(calls.length)
    // The literal /users/me must be registered before /users/:id can capture it.
    if (calls.includes('GET /users/me')) {
      expect(calls.indexOf('GET /users/me')).toBeLessThan(calls.indexOf('GET /users/:id'))
    }
  })
})

describe('@molecule/api-bonds-default-hono with the Hono server', () => {
  it('serves health, answers credentialed preflights, and rejects requests without a session', async () => {
    const app = await createServer({
      setup: () => setupDefaultBonds({ env }),
      mount: mountDefaultRoutes,
    })

    const health = await app.fetch(new Request('https://api.example.test/health'))
    const preflight = await app.fetch(
      new Request('https://api.example.test/api/users/log-in', {
        method: 'OPTIONS',
        headers: {
          origin: APP_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      }),
    )
    const foreign = await app.fetch(
      new Request('https://api.example.test/health', {
        headers: { origin: 'https://evil.example.test' },
      }),
    )
    const me = await app.fetch(new Request('https://api.example.test/api/users/me'))
    const devices = await app.fetch(new Request('https://api.example.test/api/devices'))

    expect(health.status).toBe(200)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN)
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true')
    expect(preflight.headers.get('access-control-allow-headers')).toBe('content-type')
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    expect(me.status).toBe(401)
    expect(devices.status).toBe(401)
  })
})
