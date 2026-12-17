/**
 * The Amplitude analytics provider: `track` and `page` become HTTP V2 events
 * (each with an `insert_id`), `identify` becomes an Identify API update and
 * `group` a Group Identify API update, all sent in batches by one queue.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import type { AnalyticsEvent, AnalyticsPageView, AnalyticsUserProps } from '@molecule/api-analytics'

import { createAmplitudeQueue } from './queue.js'
import { resolveAmplitudeConfig } from './transport.js'
import type {
  AmplitudeAnalyticsOptions,
  AmplitudeAnalyticsProvider,
  AmplitudeDeviceFields,
  AmplitudeEvent,
} from './types.js'

/**
 * Event type `page()` sends. Different from the browser SDK's
 * `[Amplitude] Page Viewed`, so server and browser page views stay apart.
 */
export const AMPLITUDE_PAGE_EVENT_TYPE = 'Page Viewed'

/** `device_id` of events with neither `userId` nor `anonymousId`, unless `serverDeviceId` says otherwise. */
export const AMPLITUDE_DEFAULT_SERVER_DEVICE_ID = 'molecule-server'

/** The group type `group()` updates unless `groupType` / `AMPLITUDE_GROUP_TYPE` says otherwise. */
export const AMPLITUDE_DEFAULT_GROUP_TYPE = 'company'

/**
 * Event property that chooses an event's `insert_id`. A non-empty string here
 * is moved out of `event_properties` and sent as the `insert_id`, so a repeated
 * call with the same value (a retried webhook) is counted once.
 */
export const AMPLITUDE_INSERT_ID_PROPERTY = 'insert_id'

/**
 * Drops `undefined` and empty-string fields.
 * @param fields - The fields.
 * @returns A copy without them.
 */
const definedOnly = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== ''))

/**
 * Checks a required id or name at the caller's line.
 * @param value - The value passed in.
 * @param what - What it is, for the message.
 * @returns The value.
 * @throws {TypeError} When it is not a non-empty string.
 */
const requireText = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`Amplitude: ${what} must be a non-empty string`)
  }
  return value
}

/**
 * The event time in ms since the epoch.
 * @param timestamp - The caller's timestamp, if any.
 * @returns Its time, or now.
 * @throws {TypeError} When the timestamp is not a valid Date.
 */
const eventTime = (timestamp: Date | undefined): number => {
  if (timestamp === undefined) return Date.now()
  const ms = timestamp instanceof Date ? timestamp.getTime() : NaN
  if (!Number.isFinite(ms)) throw new TypeError('Amplitude: event timestamp must be a valid Date')
  return ms
}

/**
 * Creates an Amplitude analytics provider. Nothing is read up front: the API
 * key (`apiKey`, else `AMPLITUDE_API_KEY`) and base URL (`baseUrl`, else
 * `AMPLITUDE_BASE_URL`, else `https://api2.amplitude.com`) are resolved on
 * every call, and a call with no key rejects with a `config.notConfigured`
 * error. A call that passes resolves once its item is queued; it never waits
 * on the network.
 *
 * @param options - Batching, request and mapping settings.
 * @returns The provider.
 */
export function createProvider(
  options: AmplitudeAnalyticsOptions = {},
): AmplitudeAnalyticsProvider {
  const queue = createAmplitudeQueue(options)
  const stamp: Pick<AmplitudeDeviceFields, 'app_version' | 'platform'> = {
    ...(options.appVersion ? { app_version: options.appVersion } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  }
  const serverDeviceId = options.serverDeviceId?.trim() || AMPLITUDE_DEFAULT_SERVER_DEVICE_ID

  /** Throws now, at the caller's line, when no API key (or a malformed base URL) is configured. */
  const requireConfig = (): void => {
    resolveAmplitudeConfig(options)
  }

  /** Builds one HTTP V2 event. */
  const toEvent = (
    eventType: string,
    identity: { userId?: string; anonymousId?: string },
    properties: Record<string, unknown> | undefined,
    timestamp?: Date,
  ): AmplitudeEvent => {
    const { [AMPLITUDE_INSERT_ID_PROPERTY]: chosen, ...rest } = properties ?? {}
    const liftInsertId = typeof chosen === 'string' && chosen.trim() !== ''
    const eventProperties = liftInsertId ? rest : (properties ?? {})
    const userId = identity.userId || undefined
    // Amplitude refuses an event with neither id; both together merge the
    // anonymous device into the user.
    const deviceId = identity.anonymousId || (userId ? undefined : serverDeviceId)
    return {
      ...stamp,
      event_type: eventType,
      ...(userId ? { user_id: userId } : {}),
      ...(deviceId ? { device_id: deviceId } : {}),
      time: eventTime(timestamp),
      insert_id: liftInsertId ? chosen : randomUUID(),
      ...(Object.keys(eventProperties).length > 0 ? { event_properties: eventProperties } : {}),
    }
  }

  return {
    async identify(user: AnalyticsUserProps): Promise<void> {
      requireConfig()
      const userId = requireText(user?.userId, 'identify() userId')
      const traits = definedOnly({ ...user.traits, email: user.email, name: user.name })
      queue.enqueueIdentification({
        ...stamp,
        user_id: userId,
        ...(Object.keys(traits).length > 0 ? { user_properties: { $set: traits } } : {}),
      })
    },
    async track(event: AnalyticsEvent): Promise<void> {
      requireConfig()
      const name = requireText(event?.name, 'track() event name')
      queue.enqueueEvent(toEvent(name, event, event.properties, event.timestamp))
    },
    async page(pageView: AnalyticsPageView): Promise<void> {
      requireConfig()
      const view: AnalyticsPageView = pageView ?? {}
      queue.enqueueEvent(
        toEvent(
          AMPLITUDE_PAGE_EVENT_TYPE,
          view,
          definedOnly({
            ...view.properties,
            name: view.name,
            category: view.category,
            url: view.url,
            path: view.path,
            referrer: view.referrer,
          }),
        ),
      )
    },
    async group(groupId: string, traits?: Record<string, unknown>): Promise<void> {
      requireConfig()
      const groupValue = requireText(groupId, 'group() groupId')
      const properties = definedOnly(traits ?? {})
      // Group Identify only sets properties: without traits there is nothing to send.
      if (Object.keys(properties).length === 0) return
      queue.enqueueGroupIdentification({
        group_type:
          options.groupType?.trim() ||
          process.env.AMPLITUDE_GROUP_TYPE?.trim() ||
          AMPLITUDE_DEFAULT_GROUP_TYPE,
        group_value: groupValue,
        group_properties: { $set: properties },
      })
    },
    flush: () => queue.flush(),
    shutdown: (shutdownOptions) => queue.shutdown(shutdownOptions),
    stats: () => queue.stats(),
  }
}

let defaultProvider: AmplitudeAnalyticsProvider | null = null
const getDefault = (): AmplitudeAnalyticsProvider => (defaultProvider ??= createProvider())

/**
 * The default provider, configured from `AMPLITUDE_API_KEY` /
 * `AMPLITUDE_BASE_URL` / `AMPLITUDE_GROUP_TYPE`, all read on every call.
 * Created on first use. A call with no API key rejects with a
 * `config.notConfigured` error.
 */
export const provider: AmplitudeAnalyticsProvider = {
  identify: (user) => getDefault().identify(user),
  track: (event) => getDefault().track(event),
  page: (pageView) => getDefault().page(pageView),
  group: (groupId, traits) => getDefault().group(groupId, traits),
  flush: () => getDefault().flush(),
  shutdown: (shutdownOptions) => getDefault().shutdown(shutdownOptions),
  stats: () => getDefault().stats(),
}
