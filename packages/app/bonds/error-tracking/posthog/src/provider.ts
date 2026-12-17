/**
 * PostHog error tracking provider for the browser, with no PostHog SDK.
 *
 * Builds `$exception` events itself and posts them to the project's
 * `/capture/` endpoint. Pipeline for every capture: rate-limit check ->
 * sampling -> duplicate check -> `beforeSend` -> credential scrubbing ->
 * base64 body -> `fetch` (keepalive) or `navigator.sendBeacon`.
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

import { applyChunkIds, chunkIdsByFilename } from './chunk-ids.js'
import {
  createUuid,
  exceptionsFromThrown,
  messageException,
  splitErrorMessage,
} from './exception.js'
import { createRingBuffer } from './ring-buffer.js'
import { scrubEvent } from './scrub.js'
import { captureEndpoint, createTransport, encodeBody } from './transport.js'
import type {
  PostHogBreadcrumb,
  PostHogException,
  PostHogExceptionEvent,
  PostHogExceptionProperties,
  PostHogOptions,
  PostHogStackFrame,
} from './types.js'
import { createWarnOnce, errorMessage } from './warn.js'

/** The client name sent as `$lib` on every event. */
export const LIB_NAME = 'molecule-app-error-tracking-posthog'

/** The client version sent as `$lib_version`; matches package.json. */
export const LIB_VERSION = '1.0.0'

/** PostHog Cloud US, used when no `host` is passed. */
export const DEFAULT_HOST = 'https://us.i.posthog.com'

/** Breadcrumbs kept when `maxBreadcrumbs` is not set. */
export const DEFAULT_MAX_BREADCRUMBS = 50

/** Upper bound for `maxBreadcrumbs`. */
export const MAX_BREADCRUMBS = 100

/**
 * Property names the provider sets. A tag with one of these names is
 * dropped (with one warning) instead of overwriting the provider's value.
 */
export const RESERVED_PROPERTIES: ReadonlySet<string> = new Set([
  '$exception_list',
  '$exception_level',
  '$lib',
  '$lib_version',
  '$current_url',
  '$host',
  '$pathname',
  '$raw_user_agent',
  '$process_person_profile',
  '$set',
  'release',
  'environment',
  'route',
  'component_stack',
  'extra',
  'breadcrumbs',
])

/** PostHog's SDK truncates the user agent to this length. */
const MAX_USER_AGENT_LENGTH = 1000

const LEVELS: readonly ErrorLevel[] = ['fatal', 'error', 'warning', 'info', 'debug']

/** Cross-origin scripts report only this text; PostHog's SDK drops it too. */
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

/** Define an own value without `__proto__` turning into a prototype mutation. */
const defineValue = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

/** The page URL parts and user agent PostHog's SDK sends, read at capture time. */
const pageProperties = (): Record<string, string> => {
  const properties: Record<string, string> = {}
  const page: Location | undefined = globalThis.location
  if (typeof page?.href === 'string') properties.$current_url = page.href
  if (typeof page?.host === 'string' && page.host) properties.$host = page.host
  if (typeof page?.pathname === 'string') properties.$pathname = page.pathname
  const userAgent: unknown = globalThis.navigator?.userAgent
  if (typeof userAgent === 'string' && userAgent) {
    properties.$raw_user_agent =
      userAgent.length > MAX_USER_AGENT_LENGTH
        ? `${userAgent.slice(0, MAX_USER_AGENT_LENGTH - 3)}...`
        : userAgent
  }
  return properties
}

/** An `ErrorEvent` / `PromiseRejectionEvent` passed to `captureException` reports what it carries. */
const unwrapEvent = (value: unknown): unknown => {
  if (typeof Event === 'undefined' || !(value instanceof Event)) return value
  return Reflect.get(value, 'error') ?? Reflect.get(value, 'reason') ?? value
}

/** Identity of an event for the consecutive-duplicate check. */
const signatureOf = (event: PostHogExceptionEvent): string => {
  const list = event.properties.$exception_list
  return JSON.stringify([
    event.properties.$exception_level,
    Array.isArray(list)
      ? list.map((entry) => {
          const frames = entry.stacktrace?.frames ?? []
          return [entry.type, entry.value, frames[frames.length - 1]]
        })
      : null,
  ])
}

const resolveSampleRate = (
  sampleRate: number | undefined,
  warnOnce: (key: string, message: string) => void,
): number => {
  if (sampleRate === undefined) return 1
  if (typeof sampleRate === 'number' && sampleRate >= 0 && sampleRate <= 1) return sampleRate
  const used = typeof sampleRate === 'number' && sampleRate < 0 ? 0 : 1
  warnOnce(
    'sampleRate',
    `[error-tracking] PostHog sampleRate must be a number from 0 to 1 (got ${String(sampleRate)}); ` +
      `using ${used}.`,
  )
  return used
}

const resolveMaxBreadcrumbs = (maxBreadcrumbs: number | undefined): number => {
  if (typeof maxBreadcrumbs !== 'number' || Number.isNaN(maxBreadcrumbs)) {
    return DEFAULT_MAX_BREADCRUMBS
  }
  return Math.min(MAX_BREADCRUMBS, Math.max(0, Math.floor(maxBreadcrumbs)))
}

/** The id that identifies a user to PostHog, or `undefined` for an anonymous event. */
const userId = (user: ErrorUser | null | undefined): string | undefined => {
  const id: unknown = user?.id
  if ((typeof id === 'string' && id) || (typeof id === 'number' && Number.isFinite(id))) {
    return String(id)
  }
  return undefined
}

/**
 * Creates a PostHog error tracking provider.
 *
 * Without a project API key, with a personal API key (`phx_`, a secret), or
 * with an unusable host, this logs ONE console warning and returns a no-op
 * provider instead of throwing, so an app that bonds it before configuring
 * PostHog keeps working.
 *
 * @param options - API key, host, release, environment, sampling, breadcrumb limit, tags and `beforeSend`.
 * @returns A provider for `setProvider()` from `@molecule/app-error-tracking`.
 */
export const createProvider = (options: PostHogOptions = {}): ErrorTrackingProvider => {
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''
  if (!apiKey) {
    console.warn(
      '[error-tracking] PostHog project API key not configured; errors will NOT be reported. ' +
        'Pass createProvider({ apiKey }) (canonical source: import.meta.env.VITE_POSTHOG_KEY) or ' +
        'skip bonding the provider.',
    )
    return createNoopProvider()
  }
  if (apiKey.startsWith('phx_')) {
    console.warn(
      '[error-tracking] The PostHog key passed to createProvider is a personal API key (phx_), ' +
        'a secret that must never ship in a browser bundle; errors will NOT be reported. Use the ' +
        'project API key (phc_, Project Settings > Project API key) and revoke the exposed one.',
    )
    return createNoopProvider()
  }
  const host =
    typeof options.host === 'string' && options.host.trim() ? options.host.trim() : DEFAULT_HOST
  const endpoint = captureEndpoint(host)
  if (!endpoint) {
    console.warn(
      `[error-tracking] PostHog host ${JSON.stringify(host)} is not valid; errors will NOT be ` +
        'reported. Use https://us.i.posthog.com, https://eu.i.posthog.com, a self-hosted ' +
        'https:// URL or a same-origin proxy path such as "/ingest".',
    )
    return createNoopProvider()
  }

  const warnOnce = createWarnOnce()
  const transport = createTransport(endpoint, host)
  const sampleRate = resolveSampleRate(options.sampleRate, warnOnce)
  const breadcrumbs = createRingBuffer<PostHogBreadcrumb>(
    resolveMaxBreadcrumbs(options.maxBreadcrumbs),
  )
  /** Identifies anonymous events for this page load only; nothing is stored in the browser. */
  const anonymousId = createUuid()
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
        `[error-tracking] The PostHog provider could not report an event (${errorMessage(error)}); ` +
          'it was dropped.',
      )
      return fallback
    }
  }

  const buildEvent = (
    level: ErrorLevel,
    context: ErrorContext | undefined,
    exceptions: PostHogException[],
  ): PostHogExceptionEvent => {
    const properties: PostHogExceptionProperties = {
      $exception_list: exceptions,
      $exception_level: level,
      $lib: LIB_NAME,
      $lib_version: LIB_VERSION,
      ...pageProperties(),
    }
    const eventUser = context?.user ? { ...user, ...context.user } : user
    const distinctId = userId(eventUser)
    if (distinctId === undefined) {
      // No identified user: record the event without creating a person profile.
      properties.$process_person_profile = false
    } else {
      const personProperties: NonNullable<PostHogExceptionProperties['$set']> = {}
      if (typeof eventUser?.email === 'string' && eventUser.email) {
        personProperties.email = eventUser.email
      }
      if (typeof eventUser?.username === 'string' && eventUser.username) {
        personProperties.username = eventUser.username
      }
      if (Object.keys(personProperties).length > 0) properties.$set = personProperties
    }
    if (options.release) properties.release = options.release
    if (options.environment) properties.environment = options.environment
    if (context?.route) properties.route = String(context.route)
    if (context?.componentStack) properties.component_stack = String(context.componentStack)
    if (context?.extra && Object.keys(context.extra).length > 0) {
      properties.extra = { ...context.extra }
    }
    const crumbs = breadcrumbs.toArray()
    if (crumbs.length > 0) properties.breadcrumbs = crumbs
    for (const [key, value] of Object.entries({ ...tags, ...context?.tags })) {
      if (RESERVED_PROPERTIES.has(key)) {
        warnOnce(
          `tag:${key}`,
          `[error-tracking] The tag "${key}" has the name of a property the PostHog provider ` +
            'sets, so it was not sent. Rename the tag.',
        )
        continue
      }
      defineValue(properties, key, value)
    }
    return {
      event: '$exception',
      uuid: createUuid(),
      distinct_id: distinctId ?? anonymousId,
      timestamp: new Date().toISOString(),
      properties,
    }
  }

  /** Run the delivery pipeline; returns the event UUID when a request was started. */
  const dispatch = (event: PostHogExceptionEvent): string | undefined => {
    if (transport.isRateLimited()) return undefined
    if (sampleRate < 1 && Math.random() >= sampleRate) return undefined
    const signature = signatureOf(event)
    if (signature === lastSignature) return undefined
    let finalEvent: PostHogExceptionEvent | null = event
    if (options.beforeSend) {
      try {
        finalEvent = options.beforeSend(event)
      } catch (error) {
        warnOnce(
          'beforeSend',
          `[error-tracking] PostHog beforeSend threw (${errorMessage(error)}); the event was dropped.`,
        )
        return undefined
      }
      if (!finalEvent) return undefined
    }
    // Scrub LAST so neither the caller's data nor beforeSend can put a credential on the wire.
    const scrubbed = scrubEvent(finalEvent)
    const body = encodeBody(JSON.stringify({ api_key: apiKey, ...scrubbed }))
    if (!transport.send(body)) return undefined
    lastSignature = signature
    return scrubbed.uuid
  }

  const reportErrorEvent = (event: Event): void => {
    const error: unknown = Reflect.get(event, 'error')
    const rawMessage: unknown = Reflect.get(event, 'message')
    const message = typeof rawMessage === 'string' ? rawMessage : ''
    const mechanism = { type: 'onerror', handled: false }
    if (error !== undefined && error !== null) {
      dispatch(buildEvent('error', undefined, exceptionsFromThrown(error, mechanism)))
      return
    }
    // Cross-origin script errors carry no message, stack or location worth reporting.
    if (SCRIPT_ERROR.test(message)) return
    const exception: PostHogException = {
      ...splitErrorMessage(message || 'Unknown error'),
      mechanism: { ...mechanism, synthetic: true, exception_id: 0 },
    }
    const filename: unknown = Reflect.get(event, 'filename')
    if (typeof filename === 'string' && filename) {
      const frame: PostHogStackFrame = {
        platform: 'web:javascript',
        filename,
        function: '?',
        in_app: true,
      }
      const lineno: unknown = Reflect.get(event, 'lineno')
      const colno: unknown = Reflect.get(event, 'colno')
      if (typeof lineno === 'number' && lineno > 0) frame.lineno = lineno
      if (typeof colno === 'number' && colno > 0) frame.colno = colno
      applyChunkIds([frame], chunkIdsByFilename())
      exception.stacktrace = { type: 'raw', frames: [frame] }
    }
    dispatch(buildEvent('error', undefined, [exception]))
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
      buildEvent('error', undefined, exceptionsFromThrown(reason, mechanism, 'promise rejection')),
    )
  }

  return {
    captureException(error: unknown, context?: ErrorContext): string | undefined {
      return guard(undefined, () =>
        dispatch(
          buildEvent(
            'error',
            context,
            exceptionsFromThrown(unwrapEvent(error), { type: 'generic', handled: true }),
          ),
        ),
      )
    },

    captureMessage(
      message: string,
      level?: ErrorLevel,
      context?: ErrorContext,
    ): string | undefined {
      return guard(undefined, () =>
        dispatch(
          buildEvent(normalizeLevel(level, 'info'), context, [messageException(String(message))]),
        ),
      )
    },

    addBreadcrumb(breadcrumb: ErrorBreadcrumb): void {
      guard(undefined, () => {
        // A missing, non-numeric or out-of-range time (Date cannot represent it) becomes now.
        const given =
          typeof breadcrumb.timestamp === 'number' ? new Date(breadcrumb.timestamp) : null
        const time = given && !Number.isNaN(given.getTime()) ? given : new Date()
        const crumb: PostHogBreadcrumb = {
          timestamp: time.toISOString(),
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
