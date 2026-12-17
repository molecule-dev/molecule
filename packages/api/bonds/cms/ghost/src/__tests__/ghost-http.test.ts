/**
 * Tests the Ghost provider against a real HTTP server on the loopback
 * interface, with the runtime's real `fetch`: what goes over the wire, and
 * that a redirect is refused rather than followed.
 *
 * @module
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { GhostApiError, provider } from '../index.js'

const KEY = 'fedcba9876543210fedcba9876'

/** One request the server received. */
interface SeenRequest {
  url: URL
  method: string | undefined
  headers: IncomingMessage['headers']
}

describe('@molecule/api-cms-ghost over HTTP', () => {
  const originalEnv = process.env
  const seen: SeenRequest[] = []
  let server: Server
  let origin = ''
  let respond: (response: ServerResponse) => void = (response) => response.end()

  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push({
        url: new URL(request.url ?? '/', 'http://127.0.0.1'),
        method: request.method,
        headers: request.headers,
      })
      respond(response)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })

  beforeEach(() => {
    seen.length = 0
    process.env = { ...originalEnv, GHOST_URL: origin, GHOST_CONTENT_API_KEY: KEY }
    delete process.env.GHOST_BASE_URL
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('sends the Content API request Ghost expects and maps the answer', async () => {
    respond = (response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          posts: [{ id: '5ddc9141c35e7700383b2937', slug: 'welcome', title: 'Welcome' }],
          meta: { pagination: { page: 1, limit: 1, pages: 1, total: 1 } },
        }),
      )
    }

    const entry = await provider.getEntryBySlug('posts', "it's welcome")

    expect(seen).toHaveLength(1)
    const [request] = seen
    expect(request?.method).toBe('GET')
    expect(request?.url.pathname).toBe('/ghost/api/content/posts/')
    expect(request?.url.searchParams.get('key')).toBe(KEY)
    expect(request?.url.searchParams.get('filter')).toBe("slug:'it\\'s welcome'")
    expect(request?.url.searchParams.get('include')).toBe('authors,tags')
    expect(request?.headers['accept-version']).toBe('v5.0')
    expect(request?.headers.accept).toBe('application/json')
    expect(entry).toEqual({
      id: '5ddc9141c35e7700383b2937',
      contentType: 'posts',
      slug: 'welcome',
      fields: { id: '5ddc9141c35e7700383b2937', slug: 'welcome', title: 'Welcome' },
    })
  })

  it('refuses a redirect instead of following it, and says which setting to fix', async () => {
    respond = (response) => {
      response.writeHead(301, { Location: `${origin}/moved/ghost/api/content/posts/` })
      response.end()
    }

    const error = await provider.listEntries({ contentType: 'posts' }).catch((caught) => caught)

    expect(error).toBeInstanceOf(GhostApiError)
    expect(String(error)).toMatch(/redirects are refused — set GHOST_URL/)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url.pathname).toBe('/ghost/api/content/posts/')
  })

  it('throws GhostApiError with the status for a non-JSON error page', async () => {
    respond = (response) => {
      response.writeHead(404, { 'Content-Type': 'text/html' })
      response.end('<html>Not Found</html>')
    }

    const error = await provider
      .getEntry('5ddc9141c35e7700383b2937', { contentType: 'pages' })
      .catch((caught) => caught)

    expect(error).toBeInstanceOf(GhostApiError)
    expect(error).toMatchObject({ status: 404, body: '<html>Not Found</html>' })
    expect(String(error)).toMatch(/check GHOST_URL/)
  })
})
