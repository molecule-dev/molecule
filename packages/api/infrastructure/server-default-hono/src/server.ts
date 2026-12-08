import type { Hono } from 'hono'

import { bodyParser, hasBodyParser } from '@molecule/api-middleware-body-parser'
import { cookieParser, hasCookieParser } from '@molecule/api-middleware-cookie-parser'
import { cors, hasCors } from '@molecule/api-middleware-cors'

import { createResourceRouter } from './router.js'
import type { CreateServerOptions } from './types.js'

/**
 * Builds a Hono application with the canonical API prefix and a health endpoint.
 * Give its fetch method to Bun, Deno, Workers, or the Node Hono adapter.
 * @param options - App setup and routing functions.
 * @returns The configured Hono app.
 */
export async function createServer(options: CreateServerOptions): Promise<Hono> {
  await options.setup?.()
  if (!hasBodyParser() || !hasCookieParser() || !hasCors()) {
    throw new Error(
      'Wire the Hono body parser, cookie parser, and CORS bonds before creating the server.',
    )
  }
  const root = createResourceRouter(options)
  const api = createResourceRouter(options)
  root.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'X-XSS-Protection': '0',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "frame-ancestors 'none'",
    })
    if (options.production) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload')
    }
    next()
  })
  if (options.beforeBodyParser) {
    root.use(cors, cookieParser)
    await options.beforeBodyParser(root.app)
    root.use(bodyParser)
  } else {
    root.use(bodyParser, cookieParser, cors)
  }
  const mounted = (await options.mount(api)) ?? api
  root.app.route('/api', mounted.app)
  root.get('/health', (_req, res) =>
    res.json({ status: 'ok', timestamp: new Date().toISOString() }),
  )
  return root.app
}
