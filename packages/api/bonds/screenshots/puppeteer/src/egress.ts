/**
 * The egress guard of a capture.
 *
 * Chrome makes requests on its own, so the guard sits on every request the
 * page makes: the address it was sent to, a redirect, and every resource the
 * markup names. A request is let through only when its target is, or resolves
 * to, a public address, by the rules the uptime probe dials by
 * (`resolvePublicAddress` in `@molecule/api-uptime`). Anything else is aborted.
 *
 * A browser also opens connections that are not requests — a WebSocket, a
 * speculative preconnect — and this guard does not see those. For a page you
 * do not trust, the hosted provider (`@molecule/api-screenshots-molecule`) or
 * your own network isolation is the complete answer.
 *
 * @module
 */

import type { HTTPRequest, Page } from 'puppeteer'

import { resolvePublicAddress } from '@molecule/api-uptime'

/** What a caller is told when a target is not public. */
export const PRIVATE_TARGET =
  'This capture would load a private, loopback or link-local address, so it was refused. ' +
  'Pass `allowPrivateNetworks: true` to the provider to capture pages inside your own network.'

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
    // A name that does not resolve is not a page to load either way.
    return false
  }
}

/**
 * Refuse a URL before Chrome is asked for it, so a private target fails with
 * a sentence and not a browser error.
 *
 * @param url - The address a capture was asked to load.
 * @param admit - Whether a target may be requested; the address rules by default.
 * @throws {Error} When the target is not public.
 */
export async function assertPublicTarget(url: string, admit: Admit = admitsTarget): Promise<void> {
  if (!(await admit(new URL(url)))) throw new Error(PRIVATE_TARGET)
}

/**
 * Hold every request the page makes until its target has been judged.
 *
 * @param page - The page about to load something.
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
