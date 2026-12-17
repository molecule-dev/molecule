/**
 * Conversion of thrown values into Sentry exception entries, plus event ids.
 *
 * Every property read is guarded: a hostile or broken error object (a
 * throwing `message` getter, a cyclic `cause` chain) degrades to a generic
 * entry instead of throwing into the capture path.
 *
 * @module
 */

import { parseStackFrames } from './stack.js'
import type { SentryException } from './types.js'

/** How many linked `cause` errors are reported below the captured error. */
export const MAX_CAUSES = 5

/** Read one property without letting a throwing getter escape. */
const read = (value: object, key: string): unknown => {
  try {
    return Reflect.get(value, key)
  } catch (_error) {
    // A throwing accessor is treated as an absent field.
    return undefined
  }
}

const readString = (value: object, key: string): string | undefined => {
  const field = read(value, key)
  return typeof field === 'string' ? field : undefined
}

/** `Error` instances and plain objects shaped like one (cross-realm errors, serialized errors). */
const isErrorLike = (value: unknown): value is object => {
  if (value instanceof Error) return true
  if (value === null || typeof value !== 'object') return false
  return (
    readString(value, 'message') !== undefined &&
    (readString(value, 'name') !== undefined || readString(value, 'stack') !== undefined)
  )
}

/** List up to ten own keys, sorted, for a non-Error object's summary. */
const keySummary = (value: object): string => {
  try {
    const keys = Object.keys(value).sort()
    const shown = keys.slice(0, 10).join(', ')
    return keys.length > 10 ? `${shown}, ...` : shown || '(none)'
  } catch (_error) {
    // A Proxy with a throwing ownKeys trap.
    return '(unreadable)'
  }
}

const describePrimitive = (value: unknown): string => {
  try {
    return String(value)
  } catch (_error) {
    // A Symbol.toPrimitive that throws.
    return typeof value
  }
}

/** One exception entry for one thrown value (no cause chain). */
const entryFor = (value: unknown, kind: 'exception' | 'promise rejection'): SentryException => {
  if (isErrorLike(value)) {
    const constructorFn = read(value, 'constructor')
    const constructorName = typeof constructorFn === 'function' ? constructorFn.name : ''
    const type = readString(value, 'name') || constructorName || 'Error'
    const entry: SentryException = { type, value: readString(value, 'message') ?? '' }
    const frames = parseStackFrames(readString(value, 'stack'))
    if (frames.length > 0) entry.stacktrace = { frames }
    return entry
  }
  if (typeof value === 'string') {
    return { type: kind === 'exception' ? 'Error' : 'UnhandledRejection', value }
  }
  if (value !== null && typeof value === 'object') {
    return {
      type: kind === 'exception' ? 'Error' : 'UnhandledRejection',
      value: `Non-Error ${kind} captured with keys: ${keySummary(value)}`,
    }
  }
  return {
    type: kind === 'exception' ? 'Error' : 'UnhandledRejection',
    value: `Non-Error ${kind} captured with value: ${describePrimitive(value)}`,
  }
}

/**
 * Converts a thrown value into Sentry exception entries: the value's `cause`
 * chain (up to {@link MAX_CAUSES}, cycles stopped) oldest first, the captured
 * value last, with `mechanism` on the captured value.
 *
 * @param thrown - Any thrown value: an `Error`, a string, a plain object, a primitive.
 * @param mechanism - How it was caught (`generic`/`onerror`/`onunhandledrejection`) and whether the app handled it.
 * @param kind - Wording for non-Error values.
 * @returns Entries ordered oldest cause first, the captured value last.
 */
export const exceptionsFromThrown = (
  thrown: unknown,
  mechanism: { type: string; handled: boolean },
  kind: 'exception' | 'promise rejection' = 'exception',
): SentryException[] => {
  const main = { ...entryFor(thrown, kind), mechanism }
  const chain: SentryException[] = [main]
  const seen = new Set<unknown>([thrown])
  let current: unknown = thrown
  while (chain.length <= MAX_CAUSES && current !== null && typeof current === 'object') {
    const cause = read(current, 'cause')
    if (cause === undefined || cause === null || seen.has(cause)) break
    seen.add(cause)
    chain.push(entryFor(cause, 'exception'))
    current = cause
  }
  return chain.reverse()
}

/** A Sentry message line such as `Uncaught TypeError: x is undefined`, split into type and message. */
const ERROR_MESSAGE =
  /^(?:[Uu]ncaught (?:exception: )?)?(?:((?:Eval|Internal|Range|Reference|Syntax|Type|URI|)Error): )?([\s\S]*)$/

/**
 * Splits a `window` `error` event message into a Sentry type and value, for
 * errors that reach `onerror` without an `Error` object.
 *
 * @param message - The event's message, e.g. `Uncaught TypeError: x is undefined`.
 * @returns The type (`'Error'` when absent) and the remaining message.
 */
export const splitErrorMessage = (message: string): { type: string; value: string } => {
  const match = ERROR_MESSAGE.exec(message)
  return { type: match?.[1] || 'Error', value: match?.[2] ?? message }
}

/**
 * Creates a Sentry event id: a random UUID v4 as 32 lowercase hex characters.
 *
 * @returns The event id.
 */
export const createEventId = (): string => {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID().replace(/-/g, '')
  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index++)
      bytes[index] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
