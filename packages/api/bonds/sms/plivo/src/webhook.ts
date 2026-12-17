/**
 * Plivo webhook signature verification (V3 and V2), using Node's built-in
 * `node:crypto` only.
 *
 * Plivo signs each request it makes to your URLs with your Auth Token:
 *
 * - **V3** (`X-Plivo-Signature-V3` + `X-Plivo-Signature-V3-Nonce`): HMAC-SHA256
 *   over the URL, its sorted query parameters, the sorted POST parameters and
 *   the nonce. Covers the payload. The header may hold several comma-separated
 *   signatures; any match passes.
 * - **V2** (`X-Plivo-Signature-V2` + `X-Plivo-Signature-V2-Nonce`): HMAC-SHA256
 *   over the URL without its query string, followed by the nonce. Plivo's
 *   Messaging docs name these headers for SMS status and inbound-message
 *   callbacks. V2 does NOT cover the payload.
 *
 * The `-Ma-` variants of both headers are signed with the MAIN account's Auth
 * Token (useful when the request belongs to a subaccount).
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers PLIVO_AUTH_TOKEN's definition so a missing
// token produces the actionable config error even when only webhook.js is imported.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import type { PlivoHeaderValue, PlivoWebhookParams } from './types.js'

/** Header carrying the V3 signature(s), signed with the (sub)account Auth Token. */
export const PLIVO_SIGNATURE_V3_HEADER = 'x-plivo-signature-v3'

/** Header carrying the V3 signature(s), signed with the main account's Auth Token. */
export const PLIVO_SIGNATURE_MA_V3_HEADER = 'x-plivo-signature-ma-v3'

/** Header carrying the V3 nonce. */
export const PLIVO_SIGNATURE_V3_NONCE_HEADER = 'x-plivo-signature-v3-nonce'

/** Header carrying the V2 signature, signed with the (sub)account Auth Token. */
export const PLIVO_SIGNATURE_V2_HEADER = 'x-plivo-signature-v2'

/** Header carrying the V2 signature, signed with the main account's Auth Token. */
export const PLIVO_SIGNATURE_MA_V2_HEADER = 'x-plivo-signature-ma-v2'

/** Header carrying the V2 nonce. */
export const PLIVO_SIGNATURE_V2_NONCE_HEADER = 'x-plivo-signature-v2-nonce'

/**
 * Splits an absolute URL the way Plivo's SDKs do: scheme, host (with any
 * port) and path are kept exactly as written (user info and fragment are
 * dropped), and the raw query string is returned separately.
 */
const URL_PARTS = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^/?#@]*@)?([^/?#]*)([^?#]*)(?:\?([^#]*))?/

/** A parameter name and one of its values. */
type ParamPair = readonly [string, string]

/** A URL split into the signed base and its raw query string. */
interface SplitUrl {
  base: string
  query: string
}

/**
 * Splits an absolute http(s) URL into its signed base and raw query string.
 *
 * @param url - The URL Plivo called.
 * @returns The parts, or `undefined` when the URL is not an absolute http(s) URL.
 */
const splitUrl = (url: string): SplitUrl | undefined => {
  const match = URL_PARTS.exec(url)
  if (!match) return undefined
  const [, scheme = '', authority = '', path = '', query = ''] = match
  if (!/^https?$/i.test(scheme) || !authority) return undefined
  return { base: `${scheme}://${authority}${path}`, query }
}

/**
 * Orders two strings by UTF-16 code units — the order of JavaScript's default
 * `sort()`, which Plivo's Node SDK uses.
 *
 * @param a - First string.
 * @param b - Second string.
 * @returns Negative, zero or positive.
 */
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * Sorts parameter pairs by name, then by value.
 *
 * @param pairs - The pairs to sort.
 * @returns A sorted copy.
 */
const sortPairs = (pairs: readonly ParamPair[]): ParamPair[] =>
  [...pairs].sort((a, b) => compareCodeUnits(a[0], b[0]) || compareCodeUnits(a[1], b[1]))

/**
 * Flattens webhook parameters into name/value pairs (a repeated name yields
 * one pair per value; `undefined` values are skipped).
 *
 * @param params - The request parameters, if any.
 * @returns The pairs.
 */
const paramPairs = (params: PlivoWebhookParams | undefined): ParamPair[] => {
  if (!params) return []
  if (params instanceof URLSearchParams) return [...params.entries()]
  const pairs: ParamPair[] = []
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue
    if (typeof value === 'string') {
      pairs.push([name, value])
    } else {
      for (const item of value) pairs.push([name, item])
    }
  }
  return pairs
}

/**
 * Reads one header value. A header sent more than once is ambiguous and reads
 * as missing, as does an empty one.
 *
 * @param value - The header value as Node/Express exposes it.
 * @returns The single value, or `undefined`.
 */
const singleHeader = (value: PlivoHeaderValue): string | undefined => {
  if (typeof value === 'string') return value || undefined
  if (value && value.length === 1) return value[0] || undefined
  return undefined
}

/**
 * Resolves the Auth Token used as the HMAC key. An empty key would make any
 * signature forgeable, so a missing token is a config error, never a pass.
 *
 * @param authToken - The explicit token, if given.
 * @returns The token.
 * @throws {Error} A tagged config-missing error naming `PLIVO_AUTH_TOKEN`.
 */
const resolveAuthToken = (authToken: string | undefined): string => {
  const token = authToken || process.env.PLIVO_AUTH_TOKEN
  if (!token) throw configNotConfiguredError('PLIVO_AUTH_TOKEN', 'Plivo webhook verification')
  return token
}

/**
 * Compares two signatures in constant time.
 *
 * @param expected - The signature computed here.
 * @param candidate - A signature from the request.
 * @returns `true` when they are byte-for-byte equal.
 */
const safeEqual = (expected: string, candidate: string): boolean => {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(candidate, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Computes a base64 HMAC-SHA256 with the Auth Token as key.
 *
 * @param authToken - The HMAC key.
 * @param message - The signed string.
 * @returns The base64 digest.
 */
const hmacBase64 = (authToken: string, message: string): string =>
  createHmac('sha256', authToken).update(message, 'utf8').digest('base64')

/**
 * Builds the string Plivo signs for V3, before `.` + nonce is appended.
 *
 * - GET: the URL's query parameters and `params` are merged, sorted, and
 *   appended as `?name=value&…`.
 * - POST: the URL keeps its own sorted query string; then `?` (if not already
 *   present) or `.` (after a query string) separates it from the sorted POST
 *   parameters, concatenated as `namevalue` with no delimiters.
 *
 * @param method - `GET` or `POST`.
 * @param parts - The split URL.
 * @param params - The request parameters.
 * @returns The signed base, or `undefined` for any other method.
 */
const v3SignedBase = (
  method: string,
  parts: SplitUrl,
  params: PlivoWebhookParams | undefined,
): string | undefined => {
  const queryPairs = [...new URLSearchParams(parts.query).entries()]
  const toQueryString = (pairs: readonly ParamPair[]): string =>
    sortPairs(pairs)
      .map(([name, value]) => `${name}=${value}`)
      .join('&')

  switch (method.toUpperCase()) {
    case 'GET': {
      const query = toQueryString([...queryPairs, ...paramPairs(params)])
      return query ? `${parts.base}?${query}` : parts.base
    }
    case 'POST': {
      const bodyPairs = paramPairs(params)
      const query = toQueryString(queryPairs)
      let base = parts.base
      if (query || bodyPairs.length > 0) base += `?${query}`
      if (query && bodyPairs.length > 0) base += '.'
      return (
        base +
        sortPairs(bodyPairs)
          .map(([name, value]) => `${name}${value}`)
          .join('')
      )
    }
    default:
      return undefined
  }
}

/**
 * Verifies a Plivo V3 webhook signature (`X-Plivo-Signature-V3`, or
 * `X-Plivo-Signature-Ma-V3` with the main account's token).
 *
 * Pass the EXACT public URL Plivo called — scheme, host and path as configured
 * in Plivo, plus the query string it carried (behind a TLS-terminating proxy,
 * rebuild it from the configured callback URL, not from `req.protocol`). For a
 * POST pass the parsed form body as `params`; for a GET pass the full URL and
 * omit `params` (passing the query both ways counts it twice). Never throws on
 * request input: a missing or malformed nonce, signature, URL or method
 * returns `false`.
 *
 * @param method - The request method (`GET` or `POST`; anything else fails).
 * @param url - The full URL Plivo called, including its query string.
 * @param params - POST form parameters (or extra GET parameters), if any.
 * @param nonce - The `X-Plivo-Signature-V3-Nonce` header.
 * @param signatureHeader - The `X-Plivo-Signature-V3` header (comma-separated signatures allowed).
 * @param authToken - The Auth Token to verify with. Defaults to `process.env.PLIVO_AUTH_TOKEN`, read on each call.
 * @returns `true` when one of the header's signatures matches.
 * @throws {Error} A tagged config-missing error when no Auth Token is configured.
 */
export function verifyWebhookSignatureV3(
  method: string,
  url: string,
  params: PlivoWebhookParams | undefined,
  nonce: PlivoHeaderValue,
  signatureHeader: PlivoHeaderValue,
  authToken?: string,
): boolean {
  const token = resolveAuthToken(authToken)
  const nonceValue = singleHeader(nonce)
  const signatures = singleHeader(signatureHeader)
  if (!nonceValue || !signatures) return false
  const parts = splitUrl(url)
  if (!parts) return false
  const base = v3SignedBase(method, parts, params)
  if (base === undefined) return false

  const expected = hmacBase64(token, `${base}.${nonceValue}`)
  let matched = false
  for (const candidate of signatures.split(',')) {
    // Every candidate is compared (no early exit) so timing does not reveal which matched.
    if (safeEqual(expected, candidate.trim())) matched = true
  }
  return matched
}

/**
 * Verifies a Plivo V2 webhook signature (`X-Plivo-Signature-V2`, or
 * `X-Plivo-Signature-Ma-V2` with the main account's token) — the headers
 * Plivo's Messaging docs name for SMS status and inbound-message callbacks.
 *
 * The signed string is the URL without its query string, followed directly by
 * the nonce. V2 does NOT cover the request body or query, so treat the
 * callback's fields as untrusted hints: re-read the message with
 * `getStatus()` before acting on a state that matters. Never throws on
 * request input: a missing nonce, signature or bad URL returns `false`.
 *
 * @param url - The URL Plivo called (any query string is ignored).
 * @param nonce - The `X-Plivo-Signature-V2-Nonce` header.
 * @param signatureHeader - The `X-Plivo-Signature-V2` header.
 * @param authToken - The Auth Token to verify with. Defaults to `process.env.PLIVO_AUTH_TOKEN`, read on each call.
 * @returns `true` when the signature matches.
 * @throws {Error} A tagged config-missing error when no Auth Token is configured.
 */
export function verifyWebhookSignatureV2(
  url: string,
  nonce: PlivoHeaderValue,
  signatureHeader: PlivoHeaderValue,
  authToken?: string,
): boolean {
  const token = resolveAuthToken(authToken)
  const nonceValue = singleHeader(nonce)
  const signature = singleHeader(signatureHeader)
  if (!nonceValue || !signature) return false
  const parts = splitUrl(url)
  if (!parts) return false
  return safeEqual(hmacBase64(token, `${parts.base}${nonceValue}`), signature.trim())
}
