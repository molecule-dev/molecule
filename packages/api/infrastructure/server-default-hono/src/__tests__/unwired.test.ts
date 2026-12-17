import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setBodyParser } from '@molecule/api-middleware-body-parser'
import { setCookieParser } from '@molecule/api-middleware-cookie-parser'
import { setCors } from '@molecule/api-middleware-cors'

import { createServer } from '../index.js'

// Nothing is bonded when this file starts, so it is kept apart from the wired server tests.

const MESSAGE =
  'Wire the Hono body parser, cookie parser, and CORS bonds before creating the server.'

beforeEach(() => {
  vi.resetAllMocks()
})

describe('@molecule/api-server-default-hono without its middleware bonds', () => {
  it('refuses to start until all three bonds are wired, checking after setup has run', async () => {
    const mount = vi.fn()
    const setup = vi.fn()

    await expect(createServer({ setup, mount })).rejects.toThrow(MESSAGE)
    expect(setup).toHaveBeenCalledTimes(1)

    setBodyParser((_req, _res, next) => next())
    await expect(createServer({ mount })).rejects.toThrow(MESSAGE)

    setCookieParser((_req, _res, next) => next())
    await expect(createServer({ mount })).rejects.toThrow(MESSAGE)
    expect(mount).not.toHaveBeenCalled()

    const app = await createServer({
      setup: () => setCors((_req, _res, next) => next()),
      mount,
    })
    expect(mount).toHaveBeenCalledTimes(1)
    const health = await app.fetch(new Request('https://api.example.test/health'))
    expect(health.status).toBe(200)
  })
})
