/**
 * Turns app analytics data into what GA4 accepts and may lawfully store: credential-scrubbed,
 * free of personally identifiable information, with valid names and scalar values.
 *
 * Name rules and reserved names follow Google's GA4 docs ("Event naming rules", Analytics Help
 * answer 13316687, and the Measurement Protocol reference "Reserved names", both read
 * 2026-12-17): names start with a letter and use only letters, digits and underscores; event and
 * parameter names have at most 40 characters, user property names at most 24.
 *
 * @module
 */

import { snapshotAnalyticsSdkUrls } from '@molecule/app-analytics'

/** Marker written in place of a removed email address. */
const REDACTED = '[REDACTED]'

/** Prefix that turns a name GA4 would reject or reserve into an ordinary custom name. */
const CUSTOM_PREFIX = 'custom_'

const MAX_EVENT_NAME = 40
const MAX_PARAM_NAME = 40
const MAX_USER_PROPERTY_NAME = 24

/**
 * Event names GA4 reserves (web, app and Measurement Protocol lists) or collects automatically.
 * `page_view` is absent on purpose: `gtag('event', 'page_view')` is Google's documented manual
 * page view, which this provider's `page()` sends. `video_complete` is enhanced measurement's
 * video event, which the help page lists as `view_complete`.
 */
const RESERVED_EVENT_NAMES = new Set([
  'ad_activeview',
  'ad_click',
  'ad_exposure',
  'ad_impression',
  'ad_query',
  'ad_reward',
  'adunit_exposure',
  'app_clear_data',
  'app_exception',
  'app_install',
  'app_remove',
  'app_store_refund',
  'app_store_subscription_cancel',
  'app_store_subscription_renew',
  'app_update',
  'app_upgrade',
  'click',
  'dynamic_link_app_open',
  'dynamic_link_app_update',
  'dynamic_link_first_open',
  'error',
  'file_download',
  'firebase_campaign',
  'firebase_in_app_message_action',
  'firebase_in_app_message_dismiss',
  'firebase_in_app_message_impression',
  'first_open',
  'first_visit',
  'form_start',
  'form_submit',
  'in_app_purchase',
  'notification_dismiss',
  'notification_foreground',
  'notification_open',
  'notification_receive',
  'notification_send',
  'os_update',
  'screen_view',
  'scroll',
  'session_start',
  'user_engagement',
  'video_complete',
  'video_progress',
  'video_start',
  'view_complete',
  'view_search_results',
])
const RESERVED_EVENT_PREFIXES = ['firebase_', 'ga_', 'google_', 'query_id']

/**
 * Parameter names GA4 reserves, plus the gtag.js fields that change routing, identity or
 * configuration when they appear among an event's parameters (`user_id` there would re-attribute
 * the event; `send_to` would re-route it).
 */
const RESERVED_PARAM_NAMES = new Set([
  'firebase_conversion',
  'send_to',
  'groups',
  'user_id',
  'user_properties',
  'client_id',
  'session_id',
  'event_callback',
  'event_timeout',
  'send_page_view',
  'debug_mode',
  'server_container_url',
  'transport_url',
  'allow_google_signals',
  'allow_ad_personalization_signals',
])
const RESERVED_PARAM_PREFIXES = ['firebase_', 'ga_', 'google_', 'cookie_']

/** User property names GA4 reserves. */
const RESERVED_USER_PROPERTY_NAMES = new Set([
  'cid',
  'customer_id',
  'customerid',
  'first_open_after_install',
  'first_open_time',
  'first_visit_time',
  'google_allow_ad_personalization_signals',
  'last_advertising_id_reset',
  'last_deep_link_referrer',
  'last_gclid',
  'lifetime_user_engagement',
  'non_personalized_ads',
  'session_id',
  'session_number',
  'sessionid',
  'sfmc_id',
  'sid',
  'uid',
  'user_id',
  'userid',
])
const RESERVED_USER_PROPERTY_PREFIXES = ['firebase_', 'ga_', 'google_']

/** Email addresses anywhere in a string, plain (`a@b.com`) or percent-encoded (`a%40b.com`). */
const EMAIL = /[\p{L}\p{N}._%+-]+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/giu
/** The same pattern without the global flag, so `test()` keeps no position between calls. */
const HAS_EMAIL = new RegExp(EMAIL.source, 'iu')

/** A word in a field name that marks personal data on its own (`contact_email`, `billingPhone`). */
const PII_WORDS = new Set([
  'email',
  'phone',
  'telephone',
  'ssn',
  'address',
  'ip',
  'birthdate',
  'birthday',
  'dob',
  'surname',
])
/** Whole field names (letters and digits only, lower case) that are personal data. */
const PII_NAMES = new Set([
  'emailaddress',
  'mail',
  'mobile',
  'mobilenumber',
  'mobilephone',
  'phonenumber',
  'tel',
  'firstname',
  'lastname',
  'fullname',
  'givenname',
  'familyname',
  'middlename',
  'maidenname',
  'streetaddress',
  'postaladdress',
  'homeaddress',
  'ipaddress',
  'socialsecuritynumber',
  'dateofbirth',
  'birthdate',
  'birthday',
])
/** On a person (identify traits) the plain name fields identify them too. */
const PERSON_PII_NAMES = new Set(['name', 'displayname', 'username', 'nickname'])

/** Receives the original name of each field dropped as personal data. */
export type PiiListener = (field: string) => void

/**
 * Copies a value into inert data with credentials redacted, using the core's analytics scrubber.
 * The value is nested two levels deep so every field counts as application data: SDK identifier
 * exemptions (a root `token`, a direct `session_id`) never apply to it.
 *
 * @param value - Any app-supplied value.
 * @returns A detached copy with credential-named fields and URL credentials redacted.
 */
export const redactCredentials = <T>(value: T): T =>
  snapshotAnalyticsSdkUrls({ properties: { value } }).properties.value

/**
 * Reports whether a string contains an email address, plain or percent-encoded.
 *
 * @param value - The string to test.
 * @returns `true` when an email address appears in the string.
 */
export const containsEmail = (value: string): boolean => HAS_EMAIL.test(value)

/**
 * Replaces every email address in a string with `[REDACTED]`.
 *
 * @param value - The string to scrub.
 * @returns The string without email addresses.
 */
export const redactEmails = (value: string): string => value.replace(EMAIL, REDACTED)

/**
 * Scrubs a string GA4 will store: credentials in URLs and auth headers first, then email
 * addresses.
 *
 * @param value - A URL, title or other text.
 * @returns The scrubbed text.
 */
export const scrubText = (value: string): string => redactEmails(redactCredentials(value))

/**
 * Resolves a possibly relative URL (`/settings?tab=2`) against the current page, because GA4
 * reports read `page_location` as a full URL.
 *
 * @param url - An absolute or relative URL.
 * @param base - The current page URL, when there is one.
 * @returns The absolute URL, or `url` unchanged when it cannot be resolved.
 */
export const toAbsoluteUrl = (url: string, base: string | undefined): string => {
  if (!base) return url
  try {
    return new URL(url, base).href
  } catch (_error) {
    return url
  }
}

const words = (name: string): string[] =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean)

/**
 * Reports whether a field name holds personally identifiable information, which Google's
 * Analytics terms forbid sending.
 *
 * @param field - The field name as the app wrote it.
 * @param person - `true` for traits that describe the user, where plain `name` fields count too.
 * @returns `true` when the field must not reach GA4.
 */
export const isPiiField = (field: string, person = false): boolean => {
  const compact = field.toLowerCase().replace(/[^a-z\d]/g, '')
  if (PII_NAMES.has(compact) || (person && PERSON_PII_NAMES.has(compact))) return true
  return words(field).some((word) => PII_WORDS.has(word))
}

const sanitizeName = (name: string): string => name.replace(/[^\p{L}\p{N}_]/gu, '_')

const truncate = (name: string, max: number): string => Array.from(name).slice(0, max).join('')

const toGa4Name = (
  name: string,
  max: number,
  reserved: ReadonlySet<string>,
  prefixes: readonly string[],
): string => {
  const sanitized = sanitizeName(name)
  const lower = sanitized.toLowerCase()
  const rejected =
    !/^\p{L}/u.test(sanitized) ||
    reserved.has(lower) ||
    prefixes.some((prefix) => lower.startsWith(prefix))
  return truncate(rejected ? `${CUSTOM_PREFIX}${sanitized}` : sanitized, max)
}

/**
 * Converts an event name to one GA4 accepts: characters other than letters, digits and
 * underscores become `_` (`auth.login` → `auth_login`), a name that does not start with a letter
 * or that GA4 reserves gets the `custom_` prefix (`error` → `custom_error`), and the result is
 * cut to 40 characters.
 *
 * @param name - The app's event name.
 * @returns The event name sent to GA4.
 */
export const toEventName = (name: string): string =>
  toGa4Name(name, MAX_EVENT_NAME, RESERVED_EVENT_NAMES, RESERVED_EVENT_PREFIXES)

/**
 * Converts an event parameter name to one GA4 accepts, by the same rules as
 * {@link toEventName}. gtag.js control fields (`send_to`, `user_id`, `client_id`, …) get the
 * `custom_` prefix, so app data can never re-route or re-attribute an event.
 *
 * @param name - The app's property name.
 * @returns The parameter name sent to GA4.
 */
export const toParamName = (name: string): string =>
  toGa4Name(name, MAX_PARAM_NAME, RESERVED_PARAM_NAMES, RESERVED_PARAM_PREFIXES)

/**
 * Converts a user property name to one GA4 accepts: same character rules, GA4's reserved user
 * property names get the `custom_` prefix, and the result is cut to 24 characters.
 *
 * @param name - The app's trait name.
 * @returns The user property name sent to GA4.
 */
export const toUserPropertyName = (name: string): string =>
  toGa4Name(
    name,
    MAX_USER_PROPERTY_NAME,
    RESERVED_USER_PROPERTY_NAMES,
    RESERVED_USER_PROPERTY_PREFIXES,
  )

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Drops personal-data fields at every depth and removes email addresses from every string. */
const stripPii = (value: unknown, onPii: PiiListener): unknown => {
  if (typeof value === 'string') return redactEmails(value)
  if (Array.isArray(value)) return value.map((entry) => stripPii(entry, onPii))
  if (!isRecord(value)) return value
  const copy: Record<string, unknown> = {}
  for (const [field, entry] of Object.entries(value)) {
    if (typeof entry !== 'boolean' && isPiiField(field)) {
      onPii(field)
      continue
    }
    copy[field] = stripPii(entry, onPii)
  }
  return copy
}

/**
 * Converts an already credential-redacted value to what GA4 stores: strings (without email
 * addresses), finite numbers and booleans. Objects and arrays become JSON text, because gtag.js
 * would otherwise send `[object Object]`.
 */
const toScalar = (value: unknown, onPii: PiiListener): string | number | boolean | undefined => {
  if (typeof value === 'string') return redactEmails(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  if (value !== null && typeof value === 'object') return JSON.stringify(stripPii(value, onPii))
  return undefined
}

const toItems = (items: unknown[], onPii: PiiListener): Record<string, unknown>[] =>
  items.filter(isRecord).map((item) => {
    const out: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(item)) {
      if (value === null || value === undefined) continue
      if (typeof value !== 'boolean' && isPiiField(field)) {
        onPii(field)
        continue
      }
      const scalar = toScalar(value, onPii)
      if (scalar !== undefined) out[truncate(sanitizeName(field), MAX_PARAM_NAME)] = scalar
    }
    return out
  })

const toFields = (
  data: Record<string, unknown> | undefined,
  onPii: PiiListener,
  person: boolean,
  toName: (name: string) => string,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  if (!data) return out
  for (const [field, value] of Object.entries(redactCredentials(data))) {
    if (value === null || value === undefined) continue
    if (typeof value !== 'boolean' && isPiiField(field, person)) {
      onPii(field)
      continue
    }
    if (!person && field === 'items' && Array.isArray(value)) {
      out.items = toItems(value, onPii)
      continue
    }
    const scalar = toScalar(value, onPii)
    if (scalar !== undefined) out[toName(field)] = scalar
  }
  return out
}

/**
 * Converts event properties to GA4 event parameters: credentials redacted, personal-data fields
 * dropped (reported to `onPii`), email addresses removed, names made valid, and nested values
 * flattened to JSON text. An `items` array keeps its GA4 ecommerce shape: a list of flat objects.
 *
 * @param properties - The app's event properties.
 * @param onPii - Called with each field dropped as personal data.
 * @returns The parameters for `gtag('event', name, params)`.
 */
export const toEventParams = (
  properties: Record<string, unknown> | undefined,
  onPii: PiiListener,
): Record<string, unknown> => toFields(properties, onPii, false, toParamName)

/**
 * Converts identify traits to GA4 user properties, by the rules of {@link toEventParams}, with
 * plain `name` fields also treated as personal data and names cut to 24 characters.
 *
 * @param traits - The user's traits.
 * @param onPii - Called with each field dropped as personal data.
 * @returns The properties for `gtag('set', 'user_properties', properties)`.
 */
export const toUserProperties = (
  traits: Record<string, unknown> | undefined,
  onPii: PiiListener,
): Record<string, unknown> => toFields(traits, onPii, true, toUserPropertyName)
