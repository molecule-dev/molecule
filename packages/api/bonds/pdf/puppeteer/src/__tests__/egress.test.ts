/**
 * The egress guard of a PDF: the page that renders a document loads public
 * addresses only. The provider is driven with a fake page whose requests the
 * tests raise by hand; the loopback case runs a real server and the real
 * address rules.
 *
 * @module
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Uptime from '@molecule/api-uptime'

vi.mock('@molecule/api-uptime', async (importOriginal) => {
  const actual = await importOriginal<typeof Uptime>()
  return { ...actual, resolvePublicAddress: vi.fn(actual.resolvePublicAddress) }
})

vi.mock('puppeteer', () => {
  const page = {
    setDefaultTimeout: vi.fn(),
    setRequestInterception: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    setContent: vi.fn().mockResolvedValue(undefined),
    pdf: vi.fn().mockResolvedValue(new Uint8Array([37, 80, 68, 70])),
    close: vi.fn().mockResolvedValue(undefined),
  }
  const browser = {
    newPage: vi.fn().mockResolvedValue(page),
    close: vi.fn().mockResolvedValue(undefined),
    connected: true,
  }
  return { default: { launch: vi.fn().mockResolvedValue(browser) }, __page: page }
})

type Request = { url: () => string; continue: () => Promise<void>; abort: () => Promise<void> }
type Page = {
  setRequestInterception: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  off: ReturnType<typeof vi.fn>
  setContent: ReturnType<typeof vi.fn>
}

async function fakePage(): Promise<Page> {
  return (await import('puppeteer')).__page as Page
}

/** Raise one page request and wait until the guard has answered it. */
async function pageRequests(page: Page, url: string): Promise<Request> {
  const call = page.on.mock.calls.find(([event]) => event === 'request')
  if (!call) throw new Error('the provider attached no request handler')
  const request = {
    url: () => url,
    continue: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
  }
  ;(call[1] as (request: Request) => void)(request)
  await vi.waitFor(() => {
    if (!request.continue.mock.calls.length && !request.abort.mock.calls.length) {
      throw new Error('not answered yet')
    }
  })
  return request
}

let server: Server
let hits: number

beforeEach(async () => {
  vi.clearAllMocks()
  hits = 0
  server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"secret":"instance"}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
})

describe('api-pdf-puppeteer egress', () => {
  it('EXPLOIT BLOCKED: does not load the private resources a document names', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().fromHTML(
      '<h1>Invoice</h1><img src="http://169.254.169.254/latest/meta-data/iam/security-credentials/">',
    )
    const page = await fakePage()
    for (const url of [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://10.0.0.5:6379/',
      `http://localhost:${(server.address() as AddressInfo).port}/admin`,
      'http://[::1]:8080/actuator/env',
      'file:///etc/passwd',
    ]) {
      const request = await pageRequests(page, url)
      expect(request.abort, url).toHaveBeenCalledWith('blockedbyclient')
    }
    expect(hits).toBe(0)
  })

  it('EXPLOIT BLOCKED: a value interpolated by fromTemplate cannot name a private resource', async () => {
    const { createProvider } = await import('../provider.js')
    // The value is escaped, so it lands as text; a document that names the
    // address some other way is still held by the page's guard.
    await createProvider().fromTemplate('<p>{{ logo }}</p>', {
      logo: '<img src="http://192.168.1.10/config">',
    })
    const request = await pageRequests(await fakePage(), 'http://192.168.1.10/config')
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient')
  })

  it('lets a document load its public resources and what it carries itself', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().fromHTML('<h1>Invoice</h1>')
    const page = await fakePage()
    for (const url of [
      'https://93.184.216.34/logo.png',
      'http://1.1.1.1/font.woff2',
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:https://example.com/1234',
      'about:blank',
    ]) {
      const request = await pageRequests(page, url)
      expect(request.continue, url).toHaveBeenCalled()
    }
  })

  it('EXPLOIT BLOCKED: does not load a name that does not resolve', async () => {
    const { resolvePublicAddress } = await import('@molecule/api-uptime')
    vi.mocked(resolvePublicAddress).mockResolvedValueOnce(null)
    const { createProvider } = await import('../provider.js')
    await createProvider().fromHTML('<h1>Invoice</h1>')
    const request = await pageRequests(await fakePage(), 'https://nx.invalid./app.js')
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient')
  })

  it('leaves the page unguarded when the caller allows private networks', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider({ allowPrivateNetworks: true }).fromHTML('<h1>Intranet</h1>')
    const page = await fakePage()
    expect(page.setContent).toHaveBeenCalled()
    expect(page.setRequestInterception).not.toHaveBeenCalled()
    expect(page.on).not.toHaveBeenCalled()
  })

  it('stops guarding when the page closes', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().fromHTML('<h1>Invoice</h1>')
    expect((await fakePage()).off).toHaveBeenCalledWith('request', expect.any(Function))
  })
})
