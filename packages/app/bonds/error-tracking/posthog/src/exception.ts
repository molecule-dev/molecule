/**
 * Conversion of thrown values into PostHog `$exception_list` entries, plus
 * event UUIDs.
 *
 * Every property read is guarded: a hostile or broken error object (a
 * throwing `message` getter, a cyclic `cause` chain) degrades to a generic
 * entry instead of throwing into the capture path.
 *
 * @module
 */

import { applyChunkIds, chunkIdsByFilename } from './chunk-ids.js'
import { parseStackFrames } from './stack.js'
import type { PostHogException, PostHogStackFrame } from './types.js'

/** How many linked `cause` errors are reported after the captured error. */
export const MAX_CAUSES = 5

/** One thrown value before it is placed in the list. */
interface Entry {
  type: string
  value: string
  synthetic: boolean
  frames: PostHogStackFrame[]
}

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

/** One entry for one thrown value (no cause chain). */
const entryFor = (value: unknown, kind: 'exception' | 'promise rejection'): Entry => {
  const fallbackType = kind === 'exception' ? 'Error' : 'UnhandledRejection'
  if (isErrorLike(value)) {
    const constructorFn = read(value, 'constructor')
    const constructorName = typeof constructorFn === 'function' ? constructorFn.name : ''
    return {
      type: readString(value, 'name') || constructorName || 'Error',
      value: readString(value, 'message') ?? '',
      synthetic: false,
      frames: parseStackFrames(readString(value, 'stack')),
    }
  }
  if (typeof value === 'string') return { type: fallbackType, value, synthetic: true, frames: [] }
  const summary =
    value !== null && typeof value === 'object'
      ? `Non-Error ${kind} captured with keys: ${keySummary(value)}`
      : `Non-Error ${kind} captured with value: ${describePrimitive(value)}`
  return { type: fallbackType, value: summary, synthetic: true, frames: [] }
}

/**
 * Converts a thrown value into PostHog exception entries: the captured
 * value first (with `mechanism`), then its `cause` chain (up to
 * {@link MAX_CAUSES}, cycles stopped), each cause linked to the error it
 * caused by `parent_id`. Frames carry injected source map chunk ids.
 *
 * @param thrown - Any thrown value: an `Error`, a string, a plain object, a primitive.
 * @param mechanism - How it was caught (`generic`/`onerror`/`onunhandledrejection`) and whether the app handled it.
 * @param kind - Wording for non-Error values.
 * @returns Entries ordered captured value first, oldest cause last.
 */
export const exceptionsFromThrown = (
  thrown: unknown,
  mechanism: { type: string; handled: boolean },
  kind: 'exception' | 'promise rejection' = 'exception',
): PostHogException[] => {
  const entries: Entry[] = [entryFor(thrown, kind)]
  const seen = new Set<unknown>([thrown])
  let current: unknown = thrown
  while (entries.length <= MAX_CAUSES && current !== null && typeof current === 'object') {
    const cause = read(current, 'cause')
    if (cause === undefined || cause === null || seen.has(cause)) break
    seen.add(cause)
    entries.push(entryFor(cause, 'exception'))
    current = cause
  }
  const chunkIds = chunkIdsByFilename()
  return entries.map((entry, index) => {
    const exception: PostHogException = {
      type: entry.type,
      value: entry.value,
      mechanism:
        index === 0
          ? { ...mechanism, synthetic: entry.synthetic, exception_id: 0 }
          : {
              type: 'chained',
              source: 'cause',
              synthetic: entry.synthetic,
              exception_id: index,
              parent_id: index - 1,
            },
    }
    if (entry.frames.length > 0) {
      applyChunkIds(entry.frames, chunkIds)
      exception.stacktrace = { type: 'raw', frames: entry.frames }
    }
    return exception
  })
}

/**
 * The single entry for a `captureMessage` event: type `Message`, marked
 * synthetic because no `Error` was thrown.
 *
 * @param message - The message text.
 * @returns The entry.
 */
export const messageException = (message: string): PostHogException => ({
  type: 'Message',
  value: message,
  mechanism: { type: 'generic', handled: true, synthetic: true, exception_id: 0 },
})

/** A message line such as `Uncaught TypeError: x is undefined`, split into type and message. */
const ERROR_MESSAGE =
  /^(?:[Uu]ncaught (?:exception: )?)?(?:((?:Eval|Internal|Range|Reference|Syntax|Type|URI|)Error): )?([\s\S]*)$/

/**
 * Splits a `window` `error` event message into a type and value, for errors
 * that reach `onerror` without an `Error` object.
 *
 * @param message - The event's message, e.g. `Uncaught TypeError: x is undefined`.
 * @returns The type (`'Error'` when absent) and the remaining message.
 */
export const splitErrorMessage = (message: string): { type: string; value: string } => {
  const match = ERROR_MESSAGE.exec(message)
  return { type: match?.[1] || 'Error', value: match?.[2] ?? message }
}

/**
 * Creates an event UUID (random, version 4) in the standard dashed form.
 *
 * @returns The UUID.
 */
export const createUuid = (): string => {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index++)
      bytes[index] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
