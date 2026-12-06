/**
 * The egress guard of a rendered document.
 *
 * Chrome makes requests on its own, so the guard sits on every request the
 * page makes: every image, stylesheet, font or script the document names. A
 * request is let through only when its target is, or resolves to, a public
 * address, by the rules the uptime probe dials by (`resolvePublicAddress` in
 * `@molecule/api-uptime`). Anything else is aborted.
 *
 * A browser also opens connections that are not requests — a WebSocket, a
 * speculative preconnect — and this guard does not see those. For a document
 * you do not trust, the hosted provider (`@molecule/api-pdf-molecule`) or
 * your own network isolation is the complete answer.
 *
 * @module
 */

import type { HTTPRequest, Page } from 'puppeteer'

import { resolvePublicAddress } from '@molecule/api-uptime'

/** Whether a target may be requested. A test can supply the answer. */
export type Admit = (target: URL) => Promise<boolean>

/** What the page carries itself: no network is touched. */
const OFFLINE = new Set(['data:', 'blob:', 'about:'])

const admitsTarget: Admit = async (target) => {
  if (OFFLINE.has(target.protocol)) return true
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
  try {
    return (await resolvePublicAddress(target.hostname.replace(/^\[|\]$/g, ''))) !== null
  } catch (_error) {
    // A name that does not resolve is not a resource to load either way.
    return false
  }
}

/**
 * Hold every request the page makes until its target has been judged.
 *
 * @param page - The page about to render a document.
 * @param admit - Whether a target may be requested; the address rules by default.
 * @returns A function that detaches the guard.
 */
export async function guardPage(page: Page, admit: Admit = admitsTarget): Promise<() => void> {
  const onRequest = (request: HTTPRequest): void => {
    void (async () => {
      // Judged fresh for each request: nothing is remembered that a host
      // could rebind behind.
      const allowed = await judged(request.url(), admit)
      try {
        if (allowed) await request.continue()
        else await request.abort('blockedbyclient')
      } catch (_error) {
        // The page moved on while the target was judged; nothing is left to answer.
      }
    })()
  }
  await page.setRequestInterception(true)
  page.on('request', onRequest)
  return () => {
    page.off('request', onRequest)
  }
}

/** Whether a request's URL may be loaded. One that cannot be read or judged may not. */
async function judged(url: string, admit: Admit): Promise<boolean> {
  let target: URL
  try {
    target = new URL(url)
  } catch (_error) {
    return false
  }
  try {
    return await admit(target)
  } catch (_error) {
    return false
  }
}
