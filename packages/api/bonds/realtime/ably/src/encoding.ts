/**
 * Ably message payload encoding: how an event's `data` is written to, and read
 * back from, Ably's JSON wire format.
 *
 * @module
 */

/**
 * The `data` and `encoding` fields of an Ably message.
 */
export interface AblyWireData {
  /** The payload as it travels: a string, or a JSON object or array. */
  data?: unknown
  /** How `data` was encoded, as a `/`-separated list applied left to right (for example `utf-8/base64`). */
  encoding?: string
}

/**
 * Whether a value is a plain JSON object or an array.
 * @param value - The value.
 * @returns `true` for an object literal, a null-prototype object or an array.
 */
const isJsonContainer = (value: unknown): value is object => {
  if (Array.isArray(value)) return true
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Writes an event payload the way Ably's JSON REST API accepts it. Ably takes
 * a string, a JSON object or a JSON array as `data`; every other value is sent
 * as JSON text with `encoding: 'json'` (which Ably's client SDKs parse back),
 * and bytes are sent as base64.
 *
 * @param data - The event payload. `undefined` and `null` send a message with no data.
 * @returns The `data` and `encoding` fields to put on the Ably message.
 * @throws {TypeError} When the payload cannot be written as JSON (a function, a symbol, a `bigint`, a circular object).
 */
export const encodeAblyData = (data: unknown): AblyWireData => {
  if (data === undefined || data === null) return {}
  if (typeof data === 'string') return { data }
  if (data instanceof Uint8Array) {
    return { data: Buffer.from(data).toString('base64'), encoding: 'base64' }
  }

  let json: string | undefined
  try {
    json = JSON.stringify(data)
  } catch (error) {
    throw new TypeError('Realtime event data must be JSON-serializable.', { cause: error })
  }
  if (json === undefined) throw new TypeError('Realtime event data must be JSON-serializable.')

  // Object literals and arrays go as they are; a number, a boolean or a class
  // instance (a Date) is not a payload Ably accepts, so it travels as JSON text.
  return isJsonContainer(data) ? { data } : { data: json, encoding: 'json' }
}

/**
 * Reads a payload received from Ably (history, presence, webhooks) back into
 * the value that was published, undoing the `json`, `utf-8` and `base64`
 * encodings from right to left. An encoding this bond cannot undo (an
 * encrypted channel's `cipher+…`) stops the decoding and is returned with the
 * data as it was at that point.
 *
 * @param data - The message's `data` field.
 * @param encoding - The message's `encoding` field.
 * @returns The decoded payload, plus the encodings left to undo when decoding stopped early.
 */
export const decodeAblyData = (data: unknown, encoding: unknown): AblyWireData => {
  const steps = typeof encoding === 'string' && encoding ? encoding.split('/') : []
  let value = data
  while (steps.length > 0) {
    const step = steps[steps.length - 1]
    if (step === 'base64' && typeof value === 'string') {
      value = Buffer.from(value, 'base64')
    } else if (step === 'utf-8' && value instanceof Uint8Array) {
      value = Buffer.from(value).toString('utf8')
    } else if (step === 'utf-8' && typeof value === 'string') {
      // Already text: nothing to undo.
    } else if (step === 'json' && typeof value === 'string') {
      try {
        value = JSON.parse(value)
      } catch (_error) {
        // Intentional: text marked `json` that does not parse is handed over
        // as it is, with the encoding still listed, so the caller can see it.
        break
      }
    } else {
      break
    }
    steps.pop()
  }
  return {
    ...(value !== undefined && value !== null ? { data: value } : {}),
    ...(steps.length > 0 ? { encoding: steps.join('/') } : {}),
  }
}
