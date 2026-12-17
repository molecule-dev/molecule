import { type Mock, vi } from 'vitest'

import type { PlausibleEventPayload } from '../types.js'

/** What the stubbed browser page looks like. */
export interface BrowserPage {
  href?: string
  referrer?: string
  navigator?: Record<string, unknown>
}

/**
 * Stubs the browser globals the package reads: `location`, `document.referrer` and `navigator`.
 * Undo with `vi.unstubAllGlobals()`.
 */
export const stubBrowser = ({
  href = 'https://app.example.com/dashboard',
  referrer = '',
  navigator = {},
}: BrowserPage = {}): void => {
  const url = new URL(href)
  vi.stubGlobal('location', {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    hostname: url.hostname,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  })
  vi.stubGlobal('document', { referrer })
  vi.stubGlobal('navigator', { ...navigator })
}

/** Stubs `fetch` with a mock that answers `202 ok`, like Plausible for an accepted event. */
export const stubFetch = (): Mock<typeof fetch> => {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** The JSON body of one recorded `fetch` call. */
export const sentPayload = (fetchMock: Mock<typeof fetch>, index = 0): PlausibleEventPayload => {
  const init = fetchMock.mock.calls[index]?.[1]
  if (typeof init?.body !== 'string') throw new Error(`fetch call ${index} has no string body`)
  const payload: PlausibleEventPayload = JSON.parse(init.body)
  return payload
}

/** The URL of one recorded `fetch` call. */
export const sentUrl = (fetchMock: Mock<typeof fetch>, index = 0): string => {
  const input = fetchMock.mock.calls[index]?.[0]
  if (typeof input !== 'string') throw new Error(`fetch call ${index} has no string URL`)
  return input
}
