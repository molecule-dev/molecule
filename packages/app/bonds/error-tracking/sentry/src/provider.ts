/**
 * Sentry error tracking provider for the browser, with no Sentry SDK.
 *
 * Builds Sentry events itself and posts them as envelopes to the project's
 * ingestion endpoint. Pipeline for every capture: rate-limit check ->
 * sampling -> duplicate check -> `beforeSend` -> credential scrubbing ->
 * envelope -> `fetch` (keepalive) or `navigator.sendBeacon`.
 *
 * @module
 */

import type {
  ErrorBreadcrumb,
  ErrorContext,
  ErrorLevel,
  ErrorTrackingProvider,
  ErrorUser,
} from '@molecule/app-error-tracking'
import { snapshotCredentials } from '@molecule/app-logger'

import { envelopeEndpoint, parseDsn } from './dsn.js'
import { serializeEnvelope } from './envelope.js'
import { createEventId, exceptionsFromThrown, splitErrorMessage } from './exception.js'
import { createRingBuffer } from './ring-buffer.js'
import { scrubEvent } from './scrub.js'
import { createTransport } from './transport.js'
import type {
  SentryBreadcrumb,
  SentryEvent,
  SentryException,
  SentryOptions,
  SentryStackFrame,
} from './types.js'
import { createWarnOnce, errorMessage } from './warn.js'

/** The client name reported in every event's `sdk` field. */
export const SDK_NAME = 'molecule.javascript.app-error-tracking-sentry'

/** The client version reported in every event's `sdk` field; matches package.json. */
export const SDK_VERSION = '1.0.0'

/** Most breadcrumbs kept and attached to an event. */
export const MAX_BREADCRUMBS = 50

const LEVELS: readonly ErrorLevel[] = ['fatal', 'error', 'warning', 'info', 'debug']

/** Cross-origin scripts report only this text; Sentry drops it by default too. */
const SCRIPT_ERROR = /^(?:Uncaught )?Script error\.?$/

const noop = (): void => {}

const normalizeLevel = (level: unknown, fallback: ErrorLevel): ErrorLevel =>
  LEVELS.find((known) => known === level) ?? fallback

const createNoopProvider = (): ErrorTrackingProvider => ({
  captureException: () => undefined,
  captureMessage: () => undefined,
  addBreadcrumb: noop,
  setUser: noop,
  setTag: noop,
  installGlobalHandlers: () => noop,
  flush: async () => true,
})

/** The page URL and user agent, read at capture time. */
const pageRequest = (): SentryEvent['request'] | undefined => {
  const page: Location | undefined = globalThis.location
  const navigatorApi: Navigator | undefined = globalThis.navigator
  const request: NonNullable<SentryEvent['request']> = {}
  if (typeof page?.href === 'string') request.url = page.href
  if (typeof navigatorApi?.userAgent === 'string' && navigatorApi.userAgent) {
    request.headers = { 'User-Agent': navigatorApi.userAgent }
  }
  return Object.keys(request).length > 0 ? request : undefined
}

/** An `ErrorEvent` / `PromiseRejectionEvent` passed to `captureException` reports what it carries. */
const unwrapEvent = (value: unknown): unknown => {
  if (typeof Event === 'undefined' || !(value instanceof Event)) return value
  return Reflect.get(value, 'error') ?? Reflect.get(value, 'reason') ?? value
}

/** Identity of an event for the consecutive-duplicate check. */
const signatureOf = (event: SentryEvent): string =>
  JSON.stringify([
    event.level,
    event.message,
    event.exception?.values.map((entry) => [
      entry.type,
      entry.value,
      entry.stacktrace?.frames[entry.stacktrace.frames.length - 1],
    ]),
  ])

const resolveSampleRate = (
  sampleRate: number | undefined,
  warnOnce: (key: string, message: string) => void,
): number => {
  if (sampleRate === undefined) return 1
  if (typeof sampleRate === 'number' && sampleRate >= 0 && sampleRate <= 1) return sampleRate
  const used = typeof sampleRate === 'number' && sampleRate < 0 ? 0 : 1
  warnOnce(
    'sampleRate',
    `[error-tracking] Sentry sampleRate must be a number from 0 to 1 (got ${String(sampleRate)}); ` +
      `using ${used}.`,
  )
  return used
}

const resolveMaxBreadcrumbs = (maxBreadcrumbs: number | undefined): number => {
  if (typeof maxBreadcrumbs !== 'number' || Number.isNaN(maxBreadcrumbs)) return MAX_BREADCRUMBS
  return Math.min(MAX_BREADCRUMBS, Math.max(0, Math.floor(maxBreadcrumbs)))
}

/**
 * Creates a Sentry error tracking provider.
 *
 * Without a DSN, or with an invalid one, this logs ONE console warning and
 * returns a no-op provider instead of throwing, so an app that bonds it
 * before configuring Sentry keeps working.
 *
 * @param options - DSN, release, environment, sampling, breadcrumb limit, tags and `beforeSend`.
 * @returns A provider for `setProvider()` from `@molecule/app-error-tracking`.
 */
export const createProvider = (options: SentryOptions = {}): ErrorTrackingProvider => {
  const dsnText = typeof options.dsn === 'string' ? options.dsn.trim() : ''
  if (!dsnText) {
    console.warn(
      '[error-tracking] Sentry DSN not configured; errors will NOT be reported. Pass ' +
        'createProvider({ dsn }) (canonical source: import.meta.env.VITE_SENTRY_DSN) or skip ' +
        'bonding the provider.',
    )
    return createNoopProvider()
  }
  const dsn = parseDsn(dsnText)
  if (!dsn) {
    console.warn(
      '[error-tracking] Sentry DSN is not valid (expected https://<publicKey>@<host>/<projectId>); ' +
        'errors will NOT be reported. Copy the DSN from Sentry: Project Settings > Client Keys (DSN).',
    )
    return createNoopProvider()
  }
  if (dsn.hasSecretKey) {
    console.warn(
      '[error-tracking] The Sentry DSN contains a secret key. It is never sent, but browser ' +
        'bundles are public: remove the secret part (":<secret>") from VITE_SENTRY_DSN.',
    )
  }

  const warnOnce = createWarnOnce()
  const transport = createTransport(envelopeEndpoint(dsn), dsn.host)
  const sampleRate = resolveSampleRate(options.sampleRate, warnOnce)
  const breadcrumbs = createRingBuffer<SentryBreadcrumb>(
    resolveMaxBreadcrumbs(options.maxBreadcrumbs),
  )
  const sdk = { name: SDK_NAME, version: SDK_VERSION }
  let tags: Record<string, string | number | boolean> = { ...options.tags }
  let user: ErrorUser | null = null
  let lastSignature: string | undefined
  let uninstallGlobalHandlers: (() => void) | null = null

  /** Never let an internal failure escape into app code. */
  const guard = <T>(fallback: T, body: () => T): T => {
    try {
      return body()
    } catch (error) {
      warnOnce(
        'internal',
        `[error-tracking] The Sentry provider could not report an event (${errorMessage(error)}); ` +
          'it was dropped.',
      )
      return fallback
    }
  }

  const buildEvent = (
    level: ErrorLevel,
    context: ErrorContext | undefined,
    payload: { message?: string; exception?: SentryException[] },
  ): SentryEvent => {
    const event: SentryEvent = {
      event_id: createEventId(),
      timestamp: Date.now() / 1000,
      platform: 'javascript',
      level,
      sdk,
    }
    if (options.release) event.release = options.release
    if (options.environment) event.environment = options.environment
    if (payload.message !== undefined) event.message = payload.message
    if (payload.exception) event.exception = { values: payload.exception }
    const eventTags = { ...tags, ...context?.tags }
    if (Object.keys(eventTags).length > 0) event.tags = eventTags
    if (context?.extra && Object.keys(context.extra).length > 0) event.extra = { ...context.extra }
    const eventUser = context?.user ? { ...user, ...context.user } : user
    if (eventUser && Object.keys(eventUser).length > 0) event.user = eventUser
    const crumbs = breadcrumbs.toArray()
    if (crumbs.length > 0) event.breadcrumbs = crumbs
    if (context?.route) event.transaction = context.route
    if (context?.componentStack) {
      event.contexts = { react: { componentStack: context.componentStack } }
    }
    const request = pageRequest()
    if (request) event.request = request
    return event
  }

  /** Run the delivery pipeline; returns the event id when a request was started. */
  const dispatch = (event: SentryEvent): string | undefined => {
    if (transport.isRateLimited()) return undefined
    if (sampleRate < 1 && Math.random() >= sampleRate) return undefined
    const signature = signatureOf(event)
    if (signature === lastSignature) return undefined
    let finalEvent: SentryEvent | null = event
    if (options.beforeSend) {
      try {
        finalEvent = options.beforeSend(event)
      } catch (error) {
        warnOnce(
          'beforeSend',
          `[error-tracking] Sentry beforeSend threw (${errorMessage(error)}); the event was dropped.`,
        )
        return undefined
      }
      if (!finalEvent) return undefined
    }
    // Scrub LAST so neither the caller's data nor beforeSend can put a credential on the wire.
    const scrubbed = scrubEvent(finalEvent)
    if (!transport.send(serializeEnvelope(scrubbed))) return undefined
    lastSignature = signature
    return scrubbed.event_id
  }

  const reportErrorEvent = (event: Event): void => {
    const error: unknown = Reflect.get(event, 'error')
    const rawMessage: unknown = Reflect.get(event, 'message')
    const message = typeof rawMessage === 'string' ? rawMessage : ''
    const mechanism = { type: 'onerror', handled: false }
    let values: SentryException[]
    if (error !== undefined && error !== null) {
      values = exceptionsFromThrown(error, mechanism)
    } else {
      // Cross-origin script errors carry no message, stack or location worth reporting.
      if (SCRIPT_ERROR.test(message)) return
      values = [{ ...splitErrorMessage(message || 'Unknown error'), mechanism }]
    }
    const main = values[values.length - 1]
    const filename: unknown = Reflect.get(event, 'filename')
    if (main && !main.stacktrace && typeof filename === 'string' && filename) {
      const frame: SentryStackFrame = { filename, function: '?', in_app: true }
      const lineno: unknown = Reflect.get(event, 'lineno')
      const colno: unknown = Reflect.get(event, 'colno')
      if (typeof lineno === 'number' && lineno > 0) frame.lineno = lineno
      if (typeof colno === 'number' && colno > 0) frame.colno = colno
      main.stacktrace = { frames: [frame] }
    }
    dispatch(buildEvent('error', undefined, { exception: values }))
  }

  const reportRejection = (event: Event): void => {
    let reason: unknown = Reflect.get(event, 'reason')
    // Some promise libraries dispatch a CustomEvent with the reason under `detail`.
    const detail: unknown = Reflect.get(event, 'detail')
    if (reason === undefined && detail !== null && typeof detail === 'object') {
      reason = Reflect.get(detail, 'reason')
    }
    const mechanism = { type: 'onunhandledrejection', handled: false }
    dispatch(
      buildEvent('error', undefined, {
        exception: exceptionsFromThrown(reason, mechanism, 'promise rejection'),
      }),
    )
  }

  return {
    captureException(error: unknown, context?: ErrorContext): string | undefined {
      return guard(undefined, () =>
        dispatch(
          buildEvent('error', context, {
            exception: exceptionsFromThrown(unwrapEvent(error), {
              type: 'generic',
              handled: true,
            }),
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
        const crumb: SentryBreadcrumb = {
          timestamp: timestamp / 1000,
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

    async flush(timeoutMs?: number): Promise<boolean> {
      try {
        return await transport.flush(timeoutMs)
      } catch (_error) {
        // transport.flush never rejects; this only guards the "never rejects" contract.
        return false
      }
    },
  }
}
