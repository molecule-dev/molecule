/**
 * Persona webhook signature verification (`Persona-Signature` header).
 *
 * The header holds one or more space-separated signature sets, each
 * `t=<unix seconds>,v1=<hex HMAC-SHA256>`, where the HMAC is computed with
 * the webhook secret over `${t}.${rawBody}`. While a webhook secret is
 * rotating, Persona sends one set per active secret (old one usually first),
 * so a request is authentic when ANY set matches.
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { PersonaWebhookError } from './errors.js'

/** The (lower-cased) header Persona signs webhook deliveries with. */
export const PERSONA_SIGNATURE_HEADER = 'persona-signature'

/** Default maximum age of a webhook signature timestamp, in seconds. */
export const PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300

/** One `t=…,v1=…` set from the header. */
interface SignatureSet {
  timestamp: number
  signatures: string[]
}

/**
 * Parses a `Persona-Signature` header into its signature sets. Tolerates
 * extra whitespace around separators and ignores unknown keys; a set whose
 * `t` is not a plain integer is dropped.
 *
 * @param header - The raw header value.
 * @returns Every complete set (a valid `t` and at least one `v1`).
 */
const parseSignatureHeader = (header: string): SignatureSet[] => {
  const sets: Array<{ timestamp: number | undefined; signatures: string[] }> = []
  let current: { timestamp: number | undefined; signatures: string[] } | undefined
  for (const token of header.split(/[\s,]+/)) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const key = token.slice(0, eq)
    const value = token.slice(eq + 1)
    if (!value) continue
    if (key === 't') {
      const parsed = /^\d+$/.test(value) ? Number.parseInt(value, 10) : Number.NaN
      current = { timestamp: Number.isSafeInteger(parsed) ? parsed : undefined, signatures: [] }
      sets.push(current)
    } else if (key === 'v1' && current) {
      current.signatures.push(value.toLowerCase())
    }
  }
  const complete: SignatureSet[] = []
  for (const set of sets) {
    if (set.timestamp !== undefined && set.signatures.length > 0) {
      complete.push({ timestamp: set.timestamp, signatures: set.signatures })
    }
  }
  return complete
}

/**
 * Constant-time comparison of two hex strings that returns `false` (instead
 * of throwing) when their lengths differ.
 *
 * @param a - First hex string.
 * @param b - Second hex string.
 * @returns `true` when the strings are identical.
 */
const safeEqualHex = (a: string, b: string): boolean => {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Verifies a Persona webhook signature against the raw request body.
 *
 * Pass the body exactly as received (string or Buffer) — a JSON-parsed and
 * re-serialized body never matches. Accepts the request when any signature
 * set is both fresh (within `toleranceSeconds` of `now`) and valid.
 *
 * @param payload - The raw request body.
 * @param signatureHeader - The `Persona-Signature` header value.
 * @param secret - The webhook secret (`wbhsec_…`).
 * @param toleranceSeconds - Maximum accepted timestamp age, in seconds.
 * @param now - Current epoch milliseconds (injectable for tests).
 * @throws {PersonaWebhookError} With reason `signature_missing`,
 *   `signature_malformed`, `signature_expired` or `signature_mismatch`.
 */
export const verifyPersonaSignature = (
  payload: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
  toleranceSeconds: number = PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  now: number = Date.now(),
): void => {
  if (!signatureHeader?.trim()) {
    throw new PersonaWebhookError('signature_missing', 'Persona webhook signature missing')
  }
  const sets = parseSignatureHeader(signatureHeader)
  if (sets.length === 0) {
    throw new PersonaWebhookError('signature_malformed', 'Persona webhook signature malformed')
  }

  const nowSeconds = Math.floor(now / 1000)
  let anyFresh = false
  for (const set of sets) {
    if (Math.abs(nowSeconds - set.timestamp) > toleranceSeconds) continue
    anyFresh = true
    const expected = createHmac('sha256', secret)
      .update(`${set.timestamp}.`, 'utf8')
      .update(payload)
      .digest('hex')
    if (set.signatures.some((candidate) => safeEqualHex(candidate, expected))) return
  }

  if (!anyFresh) {
    throw new PersonaWebhookError('signature_expired', 'Persona webhook signature expired')
  }
  throw new PersonaWebhookError('signature_mismatch', 'Persona webhook signature mismatch')
}
