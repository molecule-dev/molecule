/**
 * Console error tracking provider for the browser.
 *
 * Builds one structured event per capture (level, the thrown value, scope
 * tags / extra / user, breadcrumbs, route, component stack), runs
 * `beforeSend`, records it in a bounded in-memory buffer and, in `'console'`
 * mode, prints it with the console method that matches its level.
 *
 * @module
 */

import type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorUser,
} from '@molecule/app-error-tracking'
import { snapshotCredentials } from '@molecule/app-logger'

import { createEventId } from './event-id.js'
import { createRingBuffer } from './ring-buffer.js'
import type {
  ConsoleBreadcrumb,
  ConsoleErrorTrackingOptions,
  ConsoleErrorTrackingProvider,
  ConsoleEvent,
  ConsoleMechanism,
  ConsoleTrackingMode,
} from './types.js'

/** Breadcrumbs kept when `maxBreadcrumbs` is not set. */
export const DEFAULT_MAX_BREADCRUMBS = 50

/** Upper bound for `maxBreadcrumbs`. */
export const MAX_BREADCRUMBS = 100

/** Events kept for `getEvents()` when `maxEvents` is not set. */
export const DEFAULT_MAX_EVENTS = 100

/** Upper bound for `maxEvents`. */
export const MAX_EVENTS = 1000

/** Prefix of every line this provider prints. */
const PREFIX = '[error-tracking]'

const LEVELS: readonly ErrorLevel[] = ['fatal', 'error', 'warning', 'info', 'debug']

/** The console method each level prints with. */
const CONSOLE_METHOD: Readonly<Record<ErrorLevel, 'error' | 'warn' | 'info' | 'debug'>> = {
  fatal: 'error',
  error: 'error',
  warning: 'warn',
  info: 'info',
  debug: 'debug',
}

/** Cross-origin scripts report only this text; it carries nothing to debug. */
const SCRIPT_ERROR = /^(?:Uncaught )?Script error\.?$/

const noop = (): void => {}

const normalizeLevel = (level: unknown, fallback: ErrorLevel): ErrorLevel =>
  LEVELS.find((known) => known === level) ?? fallback

/** Clamp a count option into `[0, max]`, using `fallback` for a missing or non-numeric value. */
const resolveCount = (value: number | undefined, fallback: number, max: number): number => {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback
  return Math.min(max, Math.max(0, Math.floor(value)))
}

const errorMessage = (error: unknown): string => {
  try {
    if (error instanceof Error) return error.message || error.name
    return String(error)
  } catch (_describeError) {
    // A value whose toString throws.
    return 'unknown error'
  }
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

/**
 * A one-line summary of a thrown value, e.g. `TypeError: x is undefined`.
 *
 * @param error - Any thrown value.
 * @returns The summary.
 */
export const describeThrown = (error: unknown): string => {
  if (typeof error === 'string') return error
  if (error !== null && typeof error === 'object') {
    const message = read(error, 'message')
    if (typeof message === 'string') {
      const rawName = read(error, 'name')
      const name = typeof rawName === 'string' && rawName ? rawName : 'Error'
      return message ? `${name}: ${message}` : name
    }
    return 'Non-Error object thrown'
  }
  try {
    return `Non-Error value thrown: ${String(error)}`
  } catch (_error) {
    // A Symbol.toPrimitive that throws.
    return `Non-Error value thrown: ${typeof error}`
  }
}

/** An `ErrorEvent` / `PromiseRejectionEvent` passed to `captureException` reports what it carries. */
const unwrapEvent = (value: unknown): unknown => {
  if (typeof Event === 'undefined' || !(value instanceof Event)) return value
  return Reflect.get(value, 'error') ?? Reflect.get(value, 'reason') ?? value
}

/** The first line printed for an event. */
const summaryOf = (event: ConsoleEvent): string => {
  const text = 'error' in event ? describeThrown(event.error) : (event.message ?? 'Unknown error')
  if (event.mechanism?.type === 'onerror') return `Uncaught ${text}`
  if (event.mechanism?.type === 'onunhandledrejection') return `Unhandled rejection: ${text}`
  return text
}

/** The structured details printed after the summary: only the fields the event has. */
const detailsOf = (event: ConsoleEvent): Record<string, unknown> => {
  const details: Record<string, unknown> = { eventId: event.eventId, level: event.level }
  if ('error' in event) details.error = event.error
  if (event.message !== undefined) details.message = event.message
  if (event.mechanism) details.mechanism = event.mechanism
  if (event.location) details.location = event.location
  if (event.route !== undefined) details.route = event.route
  if (Object.keys(event.tags).length > 0) details.tags = event.tags
  if (Object.keys(event.extra).length > 0) details.extra = event.extra
  if (event.user) details.user = event.user
  if (event.breadcrumbs.length > 0) details.breadcrumbs = event.breadcrumbs
  if (event.componentStack !== undefined) details.componentStack = event.componentStack
  return details
}

/** What a capture contributes on top of the scope. */
interface EventPayload {
  error?: unknown
  message?: string
  mechanism?: ConsoleMechanism
  location?: ConsoleEvent['location']
}

/**
 * Creates a console error tracking provider, for development and tests.
 *
 * In `'console'` mode (the default) each event is printed with the console
 * method matching its level, as a one-line summary followed by the
 * structured event (the real `Error` object included, so the browser shows
 * its source-mapped stack). In `'memory'` mode nothing is printed. Both modes
 * keep the most recent events for `getEvents()`.
 *
 * @param options - Mode, buffer sizes, scope tags / extra and `beforeSend`.
 * @returns A provider for `setProvider()` from `@molecule/app-error-tracking`.
 */
export const createProvider = (
  options: ConsoleErrorTrackingOptions = {},
): ConsoleErrorTrackingProvider => {
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      console.warn(message)
    } catch (_error) {
      // A broken console: there is nowhere left to warn.
    }
  }

  let mode: ConsoleTrackingMode = 'console'
  if (options.mode === 'memory') mode = 'memory'
  else if (options.mode !== undefined && options.mode !== 'console') {
    warnOnce(
      'mode',
      `${PREFIX} Unknown console provider mode ${JSON.stringify(String(options.mode))}; ` +
        "using 'console'. Pass mode: 'console' or mode: 'memory'.",
    )
  }

  const breadcrumbs = createRingBuffer<ConsoleBreadcrumb>(
    resolveCount(options.maxBreadcrumbs, DEFAULT_MAX_BREADCRUMBS, MAX_BREADCRUMBS),
  )
  const events = createRingBuffer<ConsoleEvent>(
    resolveCount(options.maxEvents, DEFAULT_MAX_EVENTS, MAX_EVENTS),
  )
  let tags: Record<string, string | number | boolean> = { ...options.tags }
  let extra: Record<string, unknown> = { ...options.extra }
  let user: ErrorUser | null = null
  let uninstallGlobalHandlers: (() => void) | null = null

  /** Never let an internal failure escape into app code. */
  const guard = <T>(fallback: T, body: () => T): T => {
    try {
      return body()
    } catch (error) {
      warnOnce(
        'internal',
        `${PREFIX} The console provider could not record an event (${errorMessage(error)}); ` +
          'it was dropped.',
      )
      return fallback
    }
  }

  const buildEvent = (
    level: ErrorLevel,
    context: ErrorContext | undefined,
    payload: EventPayload,
  ): ConsoleEvent => {
    const event: ConsoleEvent = {
      eventId: createEventId(),
      timestamp: Date.now(),
      level,
      // Snapshot so later mutation of the scope or the caller's objects cannot change a recorded event.
      tags: snapshotCredentials({ ...tags, ...context?.tags }),
      extra: snapshotCredentials({ ...extra, ...context?.extra }),
      breadcrumbs: breadcrumbs.toArray(),
    }
    if ('error' in payload) event.error = payload.error
    if (payload.message !== undefined) event.message = payload.message
    if (payload.mechanism) event.mechanism = payload.mechanism
    if (payload.location) event.location = payload.location
    const eventUser = context?.user ? { ...user, ...context.user } : user
    if (eventUser && Object.keys(eventUser).length > 0) event.user = snapshotCredentials(eventUser)
    if (context?.route !== undefined) event.route = String(context.route)
    if (context?.componentStack !== undefined) {
      event.componentStack = String(context.componentStack)
    }
    return event
  }

  const print = (event: ConsoleEvent): void => {
    if (mode !== 'console') return
    const method = CONSOLE_METHOD[normalizeLevel(event.level, 'error')]
    try {
      console[method](`${PREFIX} ${summaryOf(event)}`, detailsOf(event))
    } catch (_error) {
      // A console replaced by something that throws: the event is still recorded.
    }
  }

  /** Run `beforeSend`, record and print; returns the event id unless the event was dropped. */
  const dispatch = (event: ConsoleEvent): string | undefined => {
    let finalEvent: ConsoleEvent | null = event
    if (options.beforeSend) {
      try {
        finalEvent = options.beforeSend(event)
      } catch (error) {
        warnOnce(
          'beforeSend',
          `${PREFIX} Console provider beforeSend threw (${errorMessage(error)}); the event was dropped.`,
        )
        return undefined
      }
      if (!finalEvent) return undefined
    }
    events.push(finalEvent)
    print(finalEvent)
    return finalEvent.eventId
  }

  const reportErrorEvent = (event: Event): void => {
    const mechanism: ConsoleMechanism = { type: 'onerror', handled: false }
    const error: unknown = Reflect.get(event, 'error')
    if (error !== undefined && error !== null) {
      dispatch(buildEvent('error', undefined, { error, mechanism }))
      return
    }
    const rawMessage: unknown = Reflect.get(event, 'message')
    const message = typeof rawMessage === 'string' && rawMessage ? rawMessage : 'Unknown error'
    // Cross-origin script errors carry no message, stack or location worth reporting.
    if (SCRIPT_ERROR.test(message)) return
    const payload: EventPayload = { message, mechanism }
    const filename: unknown = Reflect.get(event, 'filename')
    if (typeof filename === 'string' && filename) {
      const location: NonNullable<ConsoleEvent['location']> = { filename }
      const lineno: unknown = Reflect.get(event, 'lineno')
      const colno: unknown = Reflect.get(event, 'colno')
      if (typeof lineno === 'number' && lineno > 0) location.lineno = lineno
      if (typeof colno === 'number' && colno > 0) location.colno = colno
      payload.location = location
    }
    dispatch(buildEvent('error', undefined, payload))
  }

  const reportRejection = (event: Event): void => {
    let reason: unknown = Reflect.get(event, 'reason')
    // Some promise libraries dispatch a CustomEvent with the reason under `detail`.
    const detail: unknown = Reflect.get(event, 'detail')
    if (reason === undefined && detail !== null && typeof detail === 'object') {
      reason = Reflect.get(detail, 'reason')
    }
    dispatch(
      buildEvent('error', undefined, {
        error: reason,
        mechanism: { type: 'onunhandledrejection', handled: false },
      }),
    )
  }

  return {
    captureException(error: unknown, context?: ErrorContext): string | undefined {
      return guard(undefined, () =>
        dispatch(
          buildEvent('error', context, {
            error: unwrapEvent(error),
            mechanism: { type: 'generic', handled: true },
          }),
        ),
      )
    },

    captureMessage(
      message: string,
      level?: ErrorLevel,
      context?: ErrorContext,
    ): string | undefined {
      return guard(undefined, () =>
        dispatch(buildEvent(normalizeLevel(level, 'info'), context, { message: String(message) })),
      )
    },

    addBreadcrumb(breadcrumb: ErrorBreadcrumb): void {
      guard(undefined, () => {
        const timestamp =
          typeof breadcrumb.timestamp === 'number' && Number.isFinite(breadcrumb.timestamp)
            ? breadcrumb.timestamp
            : Date.now()
        const crumb: ConsoleBreadcrumb = {
          timestamp,
          level: normalizeLevel(breadcrumb.level, 'info'),
        }
        if (breadcrumb.category !== undefined) crumb.category = String(breadcrumb.category)
        if (breadcrumb.message !== undefined) crumb.message = String(breadcrumb.message)
        if (breadcrumb.data !== undefined) crumb.data = breadcrumb.data
        // Snapshot now: the stored copy is scrubbed and detached from later mutation.
        breadcrumbs.push(snapshotCredentials(crumb))
      })
    },

    setUser(nextUser: ErrorUser | null): void {
      guard(undefined, () => {
        user = nextUser === null ? null : snapshotCredentials({ ...nextUser })
      })
    },

    setTag(key: string, value: string | number | boolean): void {
      guard(undefined, () => {
        tags = { ...tags, [key]: value }
      })
    },

    setExtra(key: string, value: unknown): void {
      guard(undefined, () => {
        // Computed keys define own properties, so a `__proto__` key cannot change the prototype.
        const { [key]: _removed, ...rest } = extra
        extra = value === undefined ? rest : { ...rest, [key]: value }
      })
    },

    installGlobalHandlers(): () => void {
      return guard(noop, () => {
        if (uninstallGlobalHandlers) return uninstallGlobalHandlers
        const target: EventTarget | undefined = globalThis.window
        if (typeof target?.addEventListener !== 'function') return noop
        const onError = (event: Event): void => guard(undefined, () => reportErrorEvent(event))
        const onRejection = (event: Event): void => guard(undefined, () => reportRejection(event))
        target.addEventListener('error', onError)
        target.addEventListener('unhandledrejection', onRejection)
        const cleanup = (): void => {
          guard(undefined, () => {
            target.removeEventListener('error', onError)
            target.removeEventListener('unhandledrejection', onRejection)
          })
          if (uninstallGlobalHandlers === cleanup) uninstallGlobalHandlers = null
        }
        uninstallGlobalHandlers = cleanup
        return cleanup
      })
    },

    async flush(): Promise<boolean> {
      return true
    },

    getEvents(): ConsoleEvent[] {
      return events.toArray()
    },

    clearEvents(): void {
      events.clear()
    },
  }
}
