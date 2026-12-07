import type { LookupAddress } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import type { LookupFunction } from 'node:net'

import { getLogger } from '@molecule/api-bond'
import { resolvePublicAddress } from '@molecule/api-uptime'

import { MAX_AVATAR_LENGTH } from '../schema.js'

const logger = getLogger()

/** How long an avatar download may take before it is abandoned (best-effort). */
const AVATAR_FETCH_TIMEOUT_MS = 5_000

/**
 * Maximum raw image size we will inline. Base64 inflates bytes by 4/3 and the
 * data-URI prefix adds a few dozen characters, so this keeps the encoded
 * result under the schema's {@link MAX_AVATAR_LENGTH} cap.
 */
const MAX_AVATAR_BYTES = Math.floor(((MAX_AVATAR_LENGTH - 64) * 3) / 4)

/** Image content types we accept from a provider avatar URL. */
const IMAGE_CONTENT_TYPE = /^image\/(png|jpe?g|gif|webp|avif)(\s*;.*)?$/i

/** How many redirects an avatar download follows before it gives up. */
const MAX_REDIRECTS = 3

/** The status codes that say a resource has moved. */
const MOVED = new Set([301, 302, 303, 307, 308])

/**
 * Whether a URL is one an avatar may be requested from: https, and a host
 * that is not a local name. Where the host is an address, or what it resolves
 * to, is judged by {@link resolvePublicAddress} before anything is requested.
 *
 * @param url - The candidate avatar URL.
 * @returns `true` when the URL may be requested.
 */
const isSafeAvatarUrl = (url: string): boolean => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (_error) {
    // Not a URL at all: nothing to request.
    return false
  }
  if (parsed.protocol !== 'https:') return false
  // WHATWG URL keeps the brackets on IPv6 literals ("[::1]"): strip them.
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return false
  }
  return host !== ''
}

/** The URL's host without the brackets an IPv6 literal is written in. */
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '')

/**
 * A lookup that answers with the address that was judged, whatever name the
 * socket asks about. The name has nothing left to answer: it cannot resolve
 * to a private address after the check, however its records change.
 *
 * @param address - The address {@link resolvePublicAddress} returned.
 * @returns The lookup a request is dialed with.
 */
const pinnedTo =
  (address: LookupAddress): LookupFunction =>
  (_hostname, options, callback) => {
    if (options.all) callback(null, [address])
    else callback(null, address.address, address.family)
  }

/** One request to a URL whose host was already judged. */
const request = (
  target: URL,
  address: LookupAddress,
  signal: AbortSignal,
): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const req = httpsGet(target, { signal, lookup: pinnedTo(address) }, resolve)
    req.on('error', reject)
  })

/**
 * The body of a response, or `undefined` when it is empty or past `limit`.
 * Reading stops at the limit, so an oversized body is never held in memory.
 */
const readBounded = (response: IncomingMessage, limit: number): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    response.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        response.destroy()
        resolve(undefined)
        return
      }
      chunks.push(chunk)
    })
    response.on('end', () => resolve(Buffer.concat(chunks)))
    response.on('error', reject)
  })

/**
 * Downloads an OAuth provider's profile image and re-hosts it as an inline
 * `data:` URI so the stored avatar never references a third-party domain
 * (provider URLs expire, and hot-linking leaks every viewer's request to the
 * provider's CDN).
 *
 * Only public addresses are reached, the same way the uptime probe dials
 * (`resolvePublicAddress` in `@molecule/api-uptime`): each address is judged
 * before it is requested, and the socket is given the judged address itself,
 * so the host cannot answer with a private address after the check. A redirect
 * is a new request: its target is judged the same way before it is requested,
 * and no more than {@link MAX_REDIRECTS} are followed.
 *
 * Best-effort by design: any refusal or failure — non-https URL, private or
 * unresolvable host, timeout, non-image content type, oversized body — returns
 * `undefined` (logged at debug) so OAuth login/creation never fails over an
 * avatar.
 *
 * @param url - The provider profile-image URL (`OAuthUserProps.avatar`).
 * @returns The image as a `data:` URI within {@link MAX_AVATAR_LENGTH}, or `undefined`.
 */
export const fetchAvatarDataUri = async (url: string): Promise<string | undefined> => {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), AVATAR_FETCH_TIMEOUT_MS)
  try {
    let target = new URL(url)
    for (let hop = 0; ; hop++) {
      // Judged before anything is requested, on every hop.
      if (!isSafeAvatarUrl(target.href)) return undefined
      let address: LookupAddress | null
      try {
        address = await resolvePublicAddress(hostOf(target))
      } catch (error) {
        logger.debug('Avatar host did not resolve', { host: hostOf(target), error })
        return undefined
      }
      if (!address) return undefined

      const response = await request(target, address, controller.signal)
      const status = response.statusCode ?? 0
      if (MOVED.has(status)) {
        const location = response.headers.location
        response.destroy()
        if (!location || hop === MAX_REDIRECTS) return undefined
        try {
          target = new URL(location, target)
        } catch (_error) {
          return undefined
        }
        continue
      }
      if (status < 200 || status >= 300) {
        response.destroy()
        return undefined
      }

      const contentType = response.headers['content-type'] ?? ''
      const match = Array.isArray(contentType)
        ? IMAGE_CONTENT_TYPE.exec(contentType[0] ?? '')
        : IMAGE_CONTENT_TYPE.exec(contentType)
      if (!match) {
        response.destroy()
        return undefined
      }

      const declaredLength = Number(response.headers['content-length'])
      if (Number.isFinite(declaredLength) && declaredLength > MAX_AVATAR_BYTES) {
        response.destroy()
        return undefined
      }

      const buffer = await readBounded(response, MAX_AVATAR_BYTES)
      if (!buffer || buffer.byteLength === 0) return undefined

      const mime = `image/${match[1]!.toLowerCase()}`
      const dataUri = `data:${mime};base64,${buffer.toString('base64')}`
      return dataUri.length <= MAX_AVATAR_LENGTH ? dataUri : undefined
    }
  } catch (error) {
    // Best-effort: a failed avatar download must never break OAuth login.
    logger.debug('Failed to fetch OAuth avatar', { url, error })
    return undefined
  } finally {
    clearTimeout(timeout)
  }
}
