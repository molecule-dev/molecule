/**
 * Ably token requests: the canonical capability text and the HMAC-SHA256
 * signature Ably verifies.
 *
 * @see https://ably.com/docs/api/token-request-spec
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import type { AblyKey, AblyTokenRequest } from './types.js'

/**
 * Writes a capability (channel names and the operations allowed on each) as
 * the canonical text Ably signs: JSON without whitespace, channels in
 * lexicographic order, each channel's operations in lexicographic order
 * without repeats. A channel with no operations is left out.
 *
 * @param capability - Pairs of channel name and allowed operations (for an object, pass `Object.entries(object)`).
 * @returns The canonical capability text; `{}` when nothing is granted.
 */
export const canonicalAblyCapability = (
  capability: Iterable<readonly [string, readonly string[]]>,
): string => {
  const granted = new Map<string, Set<string>>()
  for (const [channel, operations] of capability) {
    if (operations.length === 0) continue
    const merged = granted.get(channel) ?? new Set<string>()
    for (const operation of operations) merged.add(operation)
    granted.set(channel, merged)
  }
  // Built by hand: an object would list integer-like channel names ("10",
  // "9") in numeric order, and could not hold a channel named "__proto__".
  const entries = [...granted.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([channel, operations]) =>
        `${JSON.stringify(channel)}:${JSON.stringify([...operations].sort())}`,
    )
  return `{${entries.join(',')}}`
}

/**
 * Signs an Ably `TokenRequest`. The signature is the base64 HMAC-SHA256, keyed
 * with the API key's secret, of the key name, ttl, capability, client ID,
 * timestamp and nonce, each followed by a newline.
 *
 * @param key - The API key's public name and its secret.
 * @param params - The fields to sign.
 * @param params.clientId - The identity the token gives its client.
 * @param params.capability - Canonical capability text (see {@link canonicalAblyCapability}).
 * @param params.ttl - Token lifetime in milliseconds.
 * @param params.timestamp - Signing time in milliseconds since the epoch. Ably rejects a request more than two minutes from its own clock.
 * @param params.nonce - A random value of at least 16 characters, never reused.
 * @returns The signed token request.
 */
export const signAblyTokenRequest = (
  key: Pick<AblyKey, 'keyName' | 'keySecret'>,
  params: { clientId: string; capability: string; ttl: number; timestamp: number; nonce: string },
): AblyTokenRequest => {
  const { clientId, capability, ttl, timestamp, nonce } = params
  const signText = `${[key.keyName, ttl, capability, clientId, timestamp, nonce].join('\n')}\n`
  const mac = createHmac('sha256', key.keySecret).update(signText, 'utf8').digest('base64')
  return { keyName: key.keyName, ttl, capability, clientId, timestamp, nonce, mac }
}
