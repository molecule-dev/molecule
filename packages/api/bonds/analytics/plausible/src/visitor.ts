/**
 * The visitor scope: gives every Plausible event sent while a request is being
 * handled that request's visitor details, without passing them through each
 * `track()` call.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import type { PlausibleVisitor } from './types.js'

const storage = new AsyncLocalStorage<PlausibleVisitor>()

/**
 * Runs `fn` with a visitor: every event sent inside it, including after an
 * `await`, carries that visitor's `User-Agent` and IP address. Call it once
 * around request handling (`app.use((req, _res, next) =>
 * runWithPlausibleVisitor({ userAgent: req.get('user-agent'), ip: req.ip, url: req.get('referer') }, next))`).
 * A nested call changes only the fields it sets.
 *
 * @param visitor - The visitor's `User-Agent`, IP address and current page.
 * @param fn - The work to run for that visitor.
 * @returns Whatever `fn` returns.
 */
export function runWithPlausibleVisitor<T>(visitor: PlausibleVisitor, fn: () => T): T {
  const merged: PlausibleVisitor = { ...storage.getStore() }
  if (visitor.userAgent !== undefined) merged.userAgent = visitor.userAgent
  if (visitor.ip !== undefined) merged.ip = visitor.ip
  if (visitor.url !== undefined) merged.url = visitor.url
  return storage.run(merged, fn)
}

/**
 * Returns the visitor of the surrounding `runWithPlausibleVisitor()` call.
 *
 * @returns The visitor, or `undefined` outside any such call.
 */
export function getPlausibleVisitor(): PlausibleVisitor | undefined {
  return storage.getStore()
}
