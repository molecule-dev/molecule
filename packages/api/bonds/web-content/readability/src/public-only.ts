/**
 * The egress guard of a `url:` read: this process opens a connection only when
 * every address the host resolves to is public.
 *
 * The address rules are the ones the uptime probe dials by (`isDialable` in
 * `@molecule/api-uptime`): one set of rules for every bond that dials out.
 *
 * Two places are checked. An address written in the URL never reaches a lookup,
 * so {@link assertPublicLiteral} judges it on its own. A host name is judged in
 * the lookup the dial itself uses ({@link createPublicLookup}), so the dial
 * connects to the address that was checked: a host that answers with a public
 * address and then a private one has nothing to switch to.
 *
 * @module
 */

import type { LookupAddress } from 'node:dns'
import { lookup as dnsLookup } from 'node:dns'
import net from 'node:net'

import { Agent } from 'undici'

import { isDialable } from '@molecule/api-uptime'

/** What a caller is told when a target is not public. */
export const PRIVATE_TARGET =
  'This URL points at a private, loopback or link-local address, so it was not read. ' +
  'Pass `allowPrivateNetworks: true` to the provider to read pages inside your own network.'

/** How a host name is resolved. A test can supply the addresses. */
export type Resolve = (hostname: string) => Promise<LookupAddress[]>

const resolveAll: Resolve = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error)
      else resolve(addresses)
    })
  })

/** The hostname of a URL without the brackets an IPv6 literal is written in. */
const bareHost = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '')

/**
 * Throws when a URL's host is an address literal that is not public. Any other
 * host passes: a name is judged when the connection is opened.
 *
 * @param url - The URL about to be requested.
 * @throws {Error} When the host is a private, loopback or link-local address.
 */
export function assertPublicLiteral(url: URL): void {
  const host = bareHost(url)
  const family = net.isIP(host)
  if (family !== 0 && !isDialable([{ address: host, family }])) throw new Error(PRIVATE_TARGET)
}

/** Whether an error, or the one it was wrapped in, is the guard refusing a target. */
export function isRefusal(error: unknown): boolean {
  return error instanceof Error && (error.message === PRIVATE_TARGET || isRefusal(error.cause))
}

/**
 * A DNS lookup for a connection. It answers only when every address is public,
 * and with those same addresses, so the dial uses what was checked.
 *
 * @param resolve - How a host name is resolved; the system resolver by default.
 * @returns The lookup an HTTP agent's connector calls.
 */
export function createPublicLookup(resolve: Resolve = resolveAll): net.LookupFunction {
  return (hostname, options, callback) => {
    void resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0 || !isDialable(addresses)) {
          callback(new Error(PRIVATE_TARGET), '')
          return
        }
        if (options?.all) {
          callback(null, addresses)
          return
        }
        const [first] = addresses
        callback(null, first!.address, first!.family)
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    )
  }
}

/**
 * An agent whose every connection is opened through {@link createPublicLookup}.
 *
 * @param resolve - How a host name is resolved; the system resolver by default.
 * @returns The agent to hand a request as its `dispatcher`.
 */
export function createPublicOnlyAgent(resolve?: Resolve): Agent {
  return new Agent({ connect: { lookup: createPublicLookup(resolve) } })
}
