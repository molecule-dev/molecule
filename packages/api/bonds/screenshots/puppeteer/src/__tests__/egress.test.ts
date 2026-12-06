/**
 * The egress guard of a capture. Chrome is let to request a target only when
 * it is, or resolves to, a public address. The provider is driven with a fake
 * page whose requests the tests raise by hand; the loopback case runs a real
 * server and the real address rules.
 *
 * @module
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('puppeteer', () => {
  const page = {
    setDefaultTimeout: vi.fn(),
    setViewport: vi.fn().mockResolvedValue(undefined),
    setRequestInterception: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
    goto: vi.fn().mockResolvedValue(null),
    setContent: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(500),
    screenshot: vi.fn().mockResolvedValue(new Uint8Array([137, 80, 78, 71])),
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
  goto: ReturnType<typeof vi.fn>
  setContent: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

async function fakePage(): Promise<Page> {
  return (await import('puppeteer')).__page as Page
}

/** The handler the provider attached to the page's `request` event. */
function requestHandler(page: Page): (request: Request) => void {
  const call = page.on.mock.calls.find(([event]) => event === 'request')
  if (!call) throw new Error('the provider attached no request handler')
  return call[1] as (request: Request) => void
}

/** Raise one page request and wait until the guard has answered it. */
async function pageRequests(page: Page, url: string): Promise<Request> {
  const request = {
    url: () => url,
    continue: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
  }
  requestHandler(page)(request)
  await vi.waitFor(() => {
    if (!request.continue.mock.calls.length && !request.abort.mock.calls.length) {
      throw new Error('not answered yet')
    }
  })
  return request
}

const REFUSED = /private, loopback or link-local address/

let server: Server
let hits: number

beforeEach(async () => {
  vi.clearAllMocks()
  hits = 0
  server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<h1>instance secrets</h1>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
})

describe('api-screenshots-puppeteer egress', () => {
  it('EXPLOIT BLOCKED: does not navigate to a loopback service, by address or by name', async () => {
    const { createProvider } = await import('../provider.js')
    const page = await fakePage()
    const port = (server.address() as AddressInfo).port
    for (const url of [`http://127.0.0.1:${port}/admin`, `http://localhost:${port}/admin`]) {
      await expect(createProvider({ reuseBrowser: false }).capture({ url })).rejects.toThrow(
        REFUSED,
      )
    }
    expect(page.goto).not.toHaveBeenCalled()
    expect(hits).toBe(0)
  })

  it('navigates to the same loopback page when the caller allows private networks', async () => {
    const { createProvider } = await import('../provider.js')
    const page = await fakePage()
    const port = (server.address() as AddressInfo).port
    await createProvider({ allowPrivateNetworks: true }).capture({
      url: `http://127.0.0.1:${port}/admin`,
    })
    expect(page.goto).toHaveBeenCalledWith(
      `http://127.0.0.1:${port}/admin`,
      expect.objectContaining({ waitUntil: 'load' }),
    )
    // Allowed means unguarded: nothing is held back from Chrome.
    expect(page.setRequestInterception).not.toHaveBeenCalled()
  })

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://[fd00::1]/',
  ])('EXPLOIT BLOCKED: refuses to navigate to %s', async (url) => {
    const { createProvider } = await import('../provider.js')
    const page = await fakePage()
    await expect(createProvider().capture({ url })).rejects.toThrow(REFUSED)
    expect(page.goto).not.toHaveBeenCalled()
  })

  it('navigates to a public address with the guard holding the page', async () => {
    const { createProvider } = await import('../provider.js')
    const page = await fakePage()
    await createProvider().capture({ url: 'https://93.184.216.34/' })
    expect(page.setRequestInterception).toHaveBeenCalledWith(true)
    expect(page.goto).toHaveBeenCalledWith('https://93.184.216.34/', expect.anything())
  })

  it('EXPLOIT BLOCKED: aborts a redirect to a private address', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().capture({ url: 'https://93.184.216.34/' })
    const page = await fakePage()
    const request = await pageRequests(page, 'http://169.254.169.254/secret')
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient')
    expect(request.continue).not.toHaveBeenCalled()
  })

  it('EXPLOIT BLOCKED: aborts the private resources a page of markup names', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().capture({ html: '<h1>a card</h1>' })
    const page = await fakePage()
    for (const url of [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://10.0.0.5:6379/',
      `http://localhost:${(server.address() as AddressInfo).port}/admin`,
      'file:///etc/passwd',
      'ftp://internal.example.com/x',
    ]) {
      const request = await pageRequests(page, url)
      expect(request.abort, url).toHaveBeenCalledWith('blockedbyclient')
    }
  })

  it('lets a page load its public resources and what it carries itself', async () => {
    const { createProvider } = await import('../provider.js')
    await createProvider().capture({ html: '<h1>a card</h1>' })
    const page = await fakePage()
    for (const url of [
      'https://93.184.216.34/app.js',
      'https://93.184.216.34/logo.png',
      'http://1.1.1.1/font.woff2',
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:https://example.com/1234',
      'about:blank',
    ]) {
      const request = await pageRequests(page, url)
      expect(request.continue, url).toHaveBeenCalled()
      expect(request.abort, url).not.toHaveBeenCalled()
    }
  })

  it('EXPLOIT BLOCKED: does not load a name that does not resolve', async () => {
    // Nothing can vouch for a name with no address, so it is not loaded.
    const { createProvider } = await import('../provider.js')
    await createProvider().capture({ html: '<h1>a card</h1>' })
    const request = await pageRequests(await fakePage(), 'https://nx.invalid./app.js')
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient')
  })

  it('EXPLOIT BLOCKED: aborts a name whose every address is private', async () => {
    // `localhost` resolves to loopback through the real address rules.
    const { createProvider } = await import('../provider.js')
    await createProvider().capture({ html: '<h1>a card</h1>' })
    const request = await pageRequests(await fakePage(), 'http://localhost:8080/actuator/env')
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient')
  })

  it('stops guarding when the page closes, and asks nothing of a page it does not hold', async () => {
    const { createProvider } = await import('../provider.js')
    const page = await fakePage()
    await createProvider().capture({ html: '<p>x</p>' })
    expect(page.off).toHaveBeenCalledWith('request', expect.any(Function))
    page.setRequestInterception.mockClear()
    page.on.mockClear()
    await createProvider({ allowPrivateNetworks: true }).capture({ url: 'http://10.0.0.1/' })
    expect(page.setRequestInterception).not.toHaveBeenCalled()
    expect(page.on).not.toHaveBeenCalled()
  })
})
