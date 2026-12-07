/**
 * The egress guard of a `url:` read. A URL a person supplies is read only when
 * every address it resolves to is public; the caller can opt into private
 * networks. The loopback tests run a real server on this machine and the real
 * `fetch`, so they prove the guard stops a read that would otherwise succeed.
 *
 * @module
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider, FETCH_LIMITS } from '../provider.js'
import { createPublicLookup, PRIVATE_TARGET } from '../public-only.js'

/** A page only reachable from inside the network, as a metadata service would serve. */
const INTERNAL_PAGE =
  '<html><head><title>Instance secrets</title></head><body><article>' +
  '<h1>Instance secrets</h1><p>access-key: not-for-the-public</p></article></body></html>'

const REFUSED = /private, loopback or link-local address/

/** A public page, as the stubbed fetch serves it. */
const PUBLIC_PAGE =
  '<html><head><title>Public</title></head><body><article><p>Page</p></article></body></html>'
const HTML = { 'content-type': 'text/html' }

let server: Server
let port: number
let hits: number

beforeEach(async () => {
  hits = 0
  server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(INTERNAL_PAGE)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await new Promise((resolve) => server.close(resolve))
})

describe('a url read reaches public addresses only', () => {
  it('EXPLOIT BLOCKED: does not read a loopback service by address', async () => {
    const p = createProvider({ timeoutMs: 5_000 })
    await expect(p.fetch({ url: `http://127.0.0.1:${port}/latest/meta-data/` })).rejects.toThrow(
      REFUSED,
    )
    expect(hits).toBe(0)
  })

  it('EXPLOIT BLOCKED: does not read a loopback service by host name', async () => {
    // `localhost` resolves to a loopback address, which the dial's own lookup sees.
    const p = createProvider({ timeoutMs: 5_000 })
    await expect(p.fetch({ url: `http://localhost:${port}/admin` })).rejects.toThrow(REFUSED)
    expect(hits).toBe(0)
  })

  it('reads the same loopback page when the caller allows private networks', async () => {
    // The same read, allowed: this is the proof the two tests above stop something real.
    const p = createProvider({ timeoutMs: 5_000, allowPrivateNetworks: true })
    const out = await p.fetch({ url: `http://localhost:${port}/admin` })
    expect(out.title).toBe('Instance secrets')
    expect(out.content).toContain('not-for-the-public')
    expect(hits).toBe(1)
  })

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://[fc00::1]/',
    'http://[fd12::1]/',
    'http://[fe80::1]/',
    'http://[::]/',
    'https://127.0.0.1:6379/',
  ])('EXPLOIT BLOCKED: refuses %s before any request is made', async (url) => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(createProvider().fetch({ url })).rejects.toThrow(REFUSED)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(['http://93.184.216.34/', 'https://[2606:2800:220:1:248:1893:25c8:1946]/'])(
    'hands a public address %s to the fetch',
    async (url) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(PUBLIC_PAGE, { status: 200, headers: HTML })),
      )
      const out = await createProvider().fetch({ url })
      expect(out.title).toBe('Public')
    },
  )

  it('sends every request through the public-only connection, one redirect hop at a time', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response(PUBLIC_PAGE, { status: 200, headers: HTML }))
    vi.stubGlobal('fetch', fetchSpy)
    await createProvider().fetch({ url: 'https://93.184.216.34/' })
    const init = fetchSpy.mock.calls[0]![1] as unknown as {
      redirect: string
      dispatcher: unknown
    }
    // Automatic redirect following would dial a hop's target without a check.
    expect(init.redirect).toBe('manual')
    expect(init.dispatcher).toBeDefined()
  })

  it('EXPLOIT BLOCKED: does not follow a redirect to a private address', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/secret' } }),
      )
    vi.stubGlobal('fetch', fetchSpy)
    await expect(createProvider().fetch({ url: 'https://93.184.216.34/' })).rejects.toThrow(REFUSED)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('follows a redirect to a public address and reports where it landed', async () => {
    const page =
      '<html><head><title>Moved</title></head><body><article><p>Page</p></article></body></html>'
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: '/posts/2' } }))
      .mockResolvedValueOnce(new Response(page, { status: 200, headers: HTML }))
    vi.stubGlobal('fetch', fetchSpy)
    const out = await createProvider().fetch({ url: 'https://93.184.216.34/posts/1' })
    expect(out.finalUrl).toBe('https://93.184.216.34/posts/2')
    expect(out.title).toBe('Moved')
    // The guarded connection is attached on every hop, not only the first.
    for (const call of fetchSpy.mock.calls) {
      expect((call[1] as unknown as { dispatcher: unknown }).dispatcher).toBeDefined()
    }
  })

  it('EXPLOIT BLOCKED: refuses a redirect to another scheme', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
      )
    vi.stubGlobal('fetch', fetchSpy)
    await expect(createProvider().fetch({ url: 'https://93.184.216.34/' })).rejects.toThrow(
      'http(s) URL',
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('stops after the redirect limit', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 302, headers: { location: '/again' } }))
    vi.stubGlobal('fetch', fetchSpy)
    await expect(createProvider().fetch({ url: 'https://93.184.216.34/' })).rejects.toThrow(
      `${FETCH_LIMITS.maxRedirects} times`,
    )
    expect(fetchSpy).toHaveBeenCalledTimes(FETCH_LIMITS.maxRedirects + 1)
  })

  it('leaves the connection alone when the caller allows private networks', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('<p>x</p>', { status: 200 }))
    vi.stubGlobal('fetch', fetchSpy)
    await createProvider({ allowPrivateNetworks: true }).fetch({
      url: 'http://169.254.169.254/',
    })
    const init = fetchSpy.mock.calls[0]![1] as unknown as { dispatcher?: unknown }
    expect(init.dispatcher).toBeUndefined()
  })
})

describe('the connection lookup', () => {
  /** Call `lookup` the way a dial does and collect what it answers. */
  function dial(
    lookup: ReturnType<typeof createPublicLookup>,
    hostname: string,
    all = true,
  ): Promise<{ error?: Error; addresses?: { address: string; family: number }[] }> {
    return new Promise((resolve) => {
      lookup(hostname, { all, family: 0, hints: 0 } as never, (error, address) => {
        resolve(
          error
            ? { error }
            : { addresses: Array.isArray(address) ? address : [{ address, family: 4 }] },
        )
      })
    })
  }

  it('EXPLOIT BLOCKED: refuses a name whose every address is private', async () => {
    const lookup = createPublicLookup(async () => [{ address: '10.1.2.3', family: 4 }])
    const out = await dial(lookup, 'intranet.example.com')
    expect(out.error?.message).toBe(PRIVATE_TARGET)
  })

  it('EXPLOIT BLOCKED: refuses a name with any private address among public ones', async () => {
    // The first answer is public; a dial that took only the first would go through.
    const lookup = createPublicLookup(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ])
    const out = await dial(lookup, 'rebind.example.com')
    expect(out.error?.message).toBe(PRIVATE_TARGET)
  })

  it('EXPLOIT BLOCKED: refuses a private address spelled as IPv6', async () => {
    const lookup = createPublicLookup(async () => [{ address: '::ffff:127.0.0.1', family: 6 }])
    expect((await dial(lookup, 'x.example.com')).error?.message).toBe(PRIVATE_TARGET)
  })

  it('EXPLOIT BLOCKED: refuses a name that resolves to nothing', async () => {
    const lookup = createPublicLookup(async () => [])
    expect((await dial(lookup, 'empty.example.com')).error).toBeInstanceOf(Error)
  })

  it('passes a resolution failure on to the dial', async () => {
    const lookup = createPublicLookup(async () => {
      throw new Error('ENOTFOUND')
    })
    expect((await dial(lookup, 'nx.example.com')).error?.message).toBe('ENOTFOUND')
  })

  it('answers with the public addresses it checked, in the form the dial asked for', async () => {
    const addresses = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]
    const lookup = createPublicLookup(async () => addresses)
    expect((await dial(lookup, 'example.com')).addresses).toEqual(addresses)
    expect((await dial(lookup, 'example.com', false)).addresses).toEqual([addresses[0]])
  })
})
