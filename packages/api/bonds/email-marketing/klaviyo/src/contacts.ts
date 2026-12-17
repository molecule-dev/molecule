/**
 * Klaviyo profile, consent and event operations behind the email-marketing
 * interface.
 *
 * Klaviyo's subscription jobs, profile import and `/events` all create a
 * profile that does not exist yet. The interface promises that
 * unsubscribing, deleting, tagging and events never create a contact, so
 * those operations look the profile up by email first.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  type MarketingContact,
  MarketingContactNotFoundError,
  type MarketingContactStatus,
  type MarketingEvent,
} from '@molecule/api-email-marketing'

import {
  filterString,
  hasControlCharacter,
  invalidResponse,
  isRecord,
  klaviyoRequest,
  type KlaviyoResponse,
} from './client.js'

/** State one provider instance shares across its operations. */
export interface KlaviyoContext {
  /** The custom profile property that holds the tag list. */
  readonly tagsProperty: string
}

/** A Klaviyo profile resource: its id and attributes. */
interface KlaviyoProfile {
  /** Klaviyo's profile id. */
  id: string
  /** The profile attributes (`email`, `first_name`, `properties`, `subscriptions`, …). */
  attributes: Record<string, unknown>
}

/** The `meta.patch_properties` operations of a profile update. */
interface PatchProperties {
  /** Values to append to list properties. */
  append?: Record<string, string[]>
  /** Values to remove from list properties. */
  unappend?: Record<string, string[]>
  /** Custom properties to remove. */
  unset?: string[]
}

/**
 * Klaviyo's standard profile attributes that `properties` may write by
 * name (`external_id` links the profile to your user id).
 */
const STANDARD_ATTRIBUTES: ReadonlySet<string> = new Set([
  'external_id',
  'phone_number',
  'organization',
  'title',
  'locale',
  'image',
  'location',
])

/** Profile fields the interface writes itself; never accepted in `properties`. */
const RESERVED_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'email',
  'first_name',
  'last_name',
  'subscriptions',
  'properties',
])

/**
 * Whether a name is a profile field the bond writes itself or a standard
 * attribute — never a custom property such as the tags property.
 * @param name - The property name.
 * @returns `true` for a reserved or standard field.
 */
export const isProfileField = (name: string): boolean =>
  RESERVED_FIELDS.has(name) || STANDARD_ATTRIBUTES.has(name)

/** How deep a custom property value may nest (objects and arrays). */
const MAX_VALUE_DEPTH = 10

/** The query parameter that asks Klaviyo for a profile's consent. */
const SUBSCRIPTIONS = { 'additional-fields[profile]': 'subscriptions' } as const

/**
 * Validates and normalizes an email: trimmed and lower-cased.
 * @param email - The caller's email.
 * @returns The normalized email.
 * @throws {TypeError} When the value is not an email address string.
 */
const normalizeEmail = (email: unknown): string => {
  if (typeof email === 'string') {
    const normalized = email.trim().toLowerCase()
    const at = normalized.indexOf('@')
    if (
      at > 0 &&
      at < normalized.length - 1 &&
      !/\s/.test(normalized) &&
      !hasControlCharacter(normalized)
    ) {
      return normalized
    }
  }
  throw new TypeError('email must be an email address string (e.g. "ada@example.com")')
}

/**
 * Validates an optional list id.
 * @param listId - The caller's list id.
 * @returns The trimmed id, or `undefined` when none was given.
 * @throws {TypeError} When `listId` is given but is not a non-blank string.
 */
const optionalListId = (listId: unknown): string | undefined => {
  if (listId === undefined) return undefined
  if (typeof listId !== 'string' || listId.trim() === '') {
    throw new TypeError(
      'listId must be a Klaviyo list ID (Lists & segments → the list → Settings → List ID), ' +
        'or omitted',
    )
  }
  return listId.trim()
}

/**
 * The list subscribe jobs use when the caller names none: `KLAVIYO_LIST_ID`,
 * read on each call.
 * @returns The list id, or `undefined` when none is configured.
 */
const defaultListId = (): string | undefined => process.env.KLAVIYO_LIST_ID?.trim() || undefined

/**
 * Validates a tag list.
 * @param tags - The caller's tags.
 * @param what - The argument name, for the message.
 * @returns The tags without duplicates; empty when `tags` is undefined.
 * @throws {TypeError} When `tags` is not an array of non-blank strings.
 */
const tagList = (tags: unknown, what: string): string[] => {
  if (tags === undefined) return []
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string' || tag.trim() === '')) {
    throw new TypeError(`${what} must be an array of tag names (non-blank strings)`)
  }
  return [...new Set(tags as string[])]
}

/**
 * Whether a value is a plain object (`{}` or `Object.create(null)`), not a
 * class instance such as a `Map` that JSON would turn into `{}`.
 * @param value - The value.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Converts a custom property value to JSON Klaviyo stores.
 * @param value - The caller's value (not `undefined`).
 * @param name - The property path, for the message.
 * @param depth - How deep the value is nested.
 * @returns The value (a Date becomes its ISO string).
 * @throws {TypeError} For a value JSON cannot carry (bigint, function, NaN, …) or one nested too deep.
 */
const toJsonValue = (value: unknown, name: string, depth = 0): unknown => {
  if (depth > MAX_VALUE_DEPTH) {
    throw new TypeError(`${name} nests deeper than ${MAX_VALUE_DEPTH} levels`)
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    if (!Number.isNaN(value.getTime())) return value.toISOString()
  } else if (Array.isArray(value)) {
    return value.map((item, index) => toJsonValue(item, `${name}[${index}]`, depth + 1))
  } else if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, toJsonValue(item, `${name}.${key}`, depth + 1)]),
    )
  }
  throw new TypeError(
    `${name} must be a string, finite number, boolean, valid Date, array or plain object`,
  )
}

/**
 * Validates a standard profile attribute written through `properties`.
 * @param key - The attribute name.
 * @param value - The caller's value (not `undefined`; `null` clears it).
 * @returns The value to send.
 * @throws {TypeError} When `location` is not an object or another attribute is not a string.
 */
const standardValue = (key: string, value: unknown): unknown => {
  if (value === null) return null
  if (key === 'location') {
    if (!isPlainObject(value)) {
      throw new TypeError(
        'contact.properties.location must be an object (address1, city, country, zip, …)',
      )
    }
    return toJsonValue(value, 'contact.properties.location')
  }
  if (typeof value !== 'string') throw new TypeError(`contact.properties.${key} must be a string`)
  return value
}

/**
 * Reads one profile resource from a JSON:API record.
 * @param record - The record.
 * @returns The profile, or `undefined` when the record is not one.
 */
const profileOf = (record: unknown): KlaviyoProfile | undefined =>
  isRecord(record) &&
  typeof record.id === 'string' &&
  record.id !== '' &&
  isRecord(record.attributes)
    ? { id: record.id, attributes: record.attributes }
    : undefined

/**
 * Reads the single profile of a `{ data: profile }` response.
 * @param operation - The provider operation.
 * @param response - The response.
 * @returns The profile.
 * @throws {KlaviyoApiError} When the body is not a profile.
 */
const singleProfile = (operation: string, response: KlaviyoResponse): KlaviyoProfile => {
  const profile = isRecord(response.body) ? profileOf(response.body.data) : undefined
  if (!profile) throw invalidResponse(operation, response, 'a Klaviyo profile')
  return profile
}

/**
 * Looks a profile up by email (`GET /profiles?filter=equals(email,"…")`).
 * Only a profile whose email matches is returned, so a filter the server
 * ignored can never hand back someone else's profile.
 * @param operation - The provider operation.
 * @param email - The normalized email.
 * @param withConsent - Whether to ask for the profile's consent (`subscriptions`).
 * @returns The profile, or `null` when none has that email.
 * @throws {KlaviyoApiError} When Klaviyo fails or answers with something else than a profile list.
 */
const findProfile = async (
  operation: string,
  email: string,
  withConsent: boolean,
): Promise<KlaviyoProfile | null> => {
  const response = await klaviyoRequest({
    operation,
    method: 'GET',
    path: '/profiles',
    query: {
      filter: `equals(email,${filterString(email)})`,
      ...(withConsent ? SUBSCRIPTIONS : {}),
    },
  })
  const data = isRecord(response.body) ? response.body.data : undefined
  if (!Array.isArray(data)) throw invalidResponse(operation, response, 'a list of profiles')
  for (const record of data) {
    const profile = profileOf(record)
    if (!profile) throw invalidResponse(operation, response, 'a list of profiles')
    const found = profile.attributes.email
    if (typeof found === 'string' && found.trim().toLowerCase() === email) return profile
  }
  return null
}

/**
 * Reads a profile and its consent by id (`GET /profiles/{id}`).
 * @param operation - The provider operation.
 * @param id - The profile id.
 * @returns The profile.
 * @throws {KlaviyoApiError} When Klaviyo fails or answers with something else than a profile.
 */
const readProfile = async (operation: string, id: string): Promise<KlaviyoProfile> =>
  singleProfile(
    operation,
    await klaviyoRequest({
      operation,
      method: 'GET',
      path: `/profiles/${encodeURIComponent(id)}`,
      query: { ...SUBSCRIPTIONS },
    }),
  )

/**
 * Applies `patch_properties` to a profile (`PATCH /profiles/{id}`). Klaviyo
 * applies append / unappend atomically, so concurrent tag writes never drop
 * each other's tags.
 * @param operation - The provider operation.
 * @param id - The profile id.
 * @param patch - The append / unappend / unset operations.
 * @throws {KlaviyoApiError} When Klaviyo rejects the update.
 */
const patchProperties = async (
  operation: string,
  id: string,
  patch: PatchProperties,
): Promise<void> => {
  await klaviyoRequest({
    operation,
    method: 'PATCH',
    path: `/profiles/${encodeURIComponent(id)}`,
    body: { data: { type: 'profile', id, attributes: {}, meta: { patch_properties: patch } } },
  })
}

/**
 * Sets email-marketing consent through a Klaviyo bulk job
 * (`POST /profile-subscription-bulk-create-jobs` or `…-delete-jobs`).
 * Klaviyo answers 202 and applies the job asynchronously.
 * @param operation - The provider operation.
 * @param consent - `'SUBSCRIBED'` or `'UNSUBSCRIBED'`.
 * @param email - The normalized email.
 * @param listId - The list the job names, if any.
 * @throws {KlaviyoApiError} When Klaviyo rejects the job.
 */
const consentJob = async (
  operation: string,
  consent: 'SUBSCRIBED' | 'UNSUBSCRIBED',
  email: string,
  listId: string | undefined,
): Promise<void> => {
  const kind = consent === 'SUBSCRIBED' ? 'create' : 'delete'
  await klaviyoRequest({
    operation,
    method: 'POST',
    path: `/profile-subscription-bulk-${kind}-jobs`,
    body: {
      data: {
        type: `profile-subscription-bulk-${kind}-job`,
        attributes: {
          profiles: {
            data: [
              {
                type: 'profile',
                attributes: { email, subscriptions: { email: { marketing: { consent } } } },
              },
            ],
          },
        },
        ...(listId === undefined
          ? {}
          : { relationships: { list: { data: { type: 'list', id: listId } } } }),
      },
    },
  })
}

/**
 * Reads a profile's email-marketing consent record.
 * @param attributes - The profile attributes (with `subscriptions`).
 * @returns The `subscriptions.email.marketing` object, if present.
 */
const marketingOf = (attributes: Record<string, unknown>): Record<string, unknown> | undefined => {
  const subscriptions = attributes.subscriptions
  const email = isRecord(subscriptions) ? subscriptions.email : undefined
  const marketing = isRecord(email) ? email.marketing : undefined
  return isRecord(marketing) ? marketing : undefined
}

/**
 * Maps Klaviyo's email-marketing consent to the interface's status.
 *
 * A hard bounce or invalid address is `'cleaned'`; `SUBSCRIBED` with no
 * suppression (and none for `listId`) is `'subscribed'`; everything else —
 * `UNSUBSCRIBED`, `NEVER_SUBSCRIBED`, a user or spam suppression — is
 * `'unsubscribed'`.
 * @param attributes - The profile attributes (with `subscriptions`).
 * @param listId - A list whose list-specific unsubscribes count, if any.
 * @returns The status, or `undefined` when the consent was not returned.
 */
const statusOf = (
  attributes: Record<string, unknown>,
  listId: string | undefined,
): MarketingContactStatus | undefined => {
  const marketing = marketingOf(attributes)
  if (!marketing) return undefined
  const reasons = (Array.isArray(marketing.suppression) ? marketing.suppression : []).map(
    (entry: unknown) => (isRecord(entry) ? entry.reason : undefined),
  )
  if (reasons.includes('HARD_BOUNCE') || reasons.includes('INVALID_EMAIL')) return 'cleaned'
  if (
    marketing.consent !== 'SUBSCRIBED' ||
    reasons.length > 0 ||
    marketing.can_receive_email_marketing === false
  ) {
    return 'unsubscribed'
  }
  const listSuppressed =
    listId !== undefined &&
    Array.isArray(marketing.list_suppressions) &&
    marketing.list_suppressions.some(
      (entry: unknown) => isRecord(entry) && entry.list_id === listId,
    )
  return listSuppressed ? 'unsubscribed' : 'subscribed'
}

/**
 * Reads the tag list from the tags property.
 * @param attributes - The profile attributes.
 * @param tagsProperty - The property that holds the tags.
 * @returns The tags, without duplicates.
 */
const tagsOf = (attributes: Record<string, unknown>, tagsProperty: string): string[] => {
  const properties = attributes.properties
  const value = isRecord(properties) ? properties[tagsProperty] : undefined
  if (typeof value === 'string') return value === '' ? [] : [value]
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((tag): tag is string => typeof tag === 'string' && tag !== ''))]
}

/**
 * Maps a Klaviyo profile to the interface's contact. `properties` holds the
 * custom properties (except the tags property) and every standard attribute
 * that is set.
 * @param profile - The profile.
 * @param context - The provider state.
 * @param email - The email asked for, used when the profile carries none.
 * @param listId - A list whose list-specific unsubscribes count, if any.
 * @returns The contact.
 */
const toContact = (
  profile: KlaviyoProfile,
  context: KlaviyoContext,
  email: string,
  listId: string | undefined,
): MarketingContact => {
  const { attributes } = profile
  const contact: MarketingContact = {
    id: profile.id,
    email: typeof attributes.email === 'string' ? attributes.email : email,
  }
  if (typeof attributes.first_name === 'string' && attributes.first_name !== '') {
    contact.firstName = attributes.first_name
  }
  if (typeof attributes.last_name === 'string' && attributes.last_name !== '') {
    contact.lastName = attributes.last_name
  }
  const status = statusOf(attributes, listId)
  if (status) contact.status = status
  contact.tags = tagsOf(attributes, context.tagsProperty)

  const custom = isRecord(attributes.properties) ? attributes.properties : {}
  const entries = Object.entries(custom).filter(([key]) => key !== context.tagsProperty)
  for (const key of STANDARD_ATTRIBUTES) {
    const value = attributes[key]
    if (value === null || value === undefined) continue
    // Klaviyo returns `location` with every field null when nothing is set.
    if (isRecord(value) && Object.values(value).every((field) => field === null)) continue
    entries.push([key, value])
  }
  contact.properties = Object.fromEntries(entries)
  return contact
}

/**
 * Builds the profile-import attributes of a write, and the custom
 * properties a `null` removes.
 * @param context - The provider state.
 * @param contact - The caller's contact.
 * @param email - The normalized email.
 * @returns The attributes and the property names to unset.
 * @throws {TypeError} When a name, `properties` or one of its values is invalid.
 */
const toImportAttributes = (
  context: KlaviyoContext,
  contact: MarketingContact,
  email: string,
): { attributes: Record<string, unknown>; unset: string[] } => {
  const { firstName, lastName, properties } = contact
  // Runtime check: callers outside TypeScript (or casting) can pass anything.
  if (properties !== undefined && !isRecord(properties)) {
    throw new TypeError(
      'contact.properties must be an object keyed by Klaviyo property name (e.g. { plan: "pro" })',
    )
  }
  const attributes: Record<string, unknown> = { email }
  for (const [key, value, what] of [
    ['first_name', firstName, 'firstName'],
    ['last_name', lastName, 'lastName'],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'string') throw new TypeError(`contact.${what} must be a string`)
    attributes[key] = value
  }

  // A Map, not an object: property names are caller data (e.g. `__proto__`).
  const custom = new Map<string, unknown>()
  const unset: string[] = []
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (value === undefined) continue
    if (RESERVED_FIELDS.has(key)) {
      throw new TypeError(
        `contact.properties.${key} is a field the interface writes itself — use the contact's ` +
          'email / firstName / lastName / status',
      )
    }
    if (key === context.tagsProperty) {
      throw new TypeError(
        `contact.properties.${key} holds the tags — pass them as contact.tags (added) or call ` +
          'removeTags()',
      )
    }
    if (STANDARD_ATTRIBUTES.has(key)) attributes[key] = standardValue(key, value)
    else if (value === null) unset.push(key)
    else custom.set(key, toJsonValue(value, `contact.properties.${key}`))
  }
  if (custom.size > 0) attributes.properties = Object.fromEntries(custom)
  return { attributes, unset }
}

/**
 * Creates or updates the profile with this email (`POST /profile-import`),
 * adds `tags` and removes `null` properties (`PATCH /profiles/{id}`), then
 * sets consent with a subscription job.
 *
 * Without `status`, a profile Klaviyo just created, or one that never had
 * email consent (`NEVER_SUBSCRIBED`), is subscribed; anyone who subscribed
 * or unsubscribed before keeps that consent.
 * @param context - The provider state.
 * @param contact - The contact to write.
 * @param listId - The list a subscribe job adds the profile to; defaults to `KLAVIYO_LIST_ID`.
 * @returns The profile as stored, with the status that was requested.
 * @throws {TypeError} When the input is invalid or `status` is `'pending'` / `'cleaned'`.
 * @throws {KlaviyoApiError} When Klaviyo rejects a write.
 */
export const upsertContact = async (
  context: KlaviyoContext,
  contact: MarketingContact,
  listId?: string,
): Promise<MarketingContact> => {
  const operation = 'upsertContact'
  if (!isRecord(contact)) throw new TypeError('contact must be an object with an email')
  const email = normalizeEmail(contact.email)
  const { status } = contact
  if (status === 'pending' || status === 'cleaned') {
    throw new TypeError(
      `Klaviyo cannot set status '${status}': Klaviyo itself holds double opt-in sign-ups until ` +
        "they confirm and suppresses bounced addresses. Write 'subscribed' or 'unsubscribed'.",
    )
  }
  if (status !== undefined && status !== 'subscribed' && status !== 'unsubscribed') {
    throw new TypeError("contact.status must be 'subscribed' or 'unsubscribed' for Klaviyo")
  }
  const list = optionalListId(listId)
  const tags = tagList(contact.tags, 'contact.tags')
  const { attributes, unset } = toImportAttributes(context, contact, email)

  const imported = await klaviyoRequest({
    operation,
    method: 'POST',
    path: '/profile-import',
    body: { data: { type: 'profile', attributes } },
  })
  const profile = singleProfile(operation, imported)

  const current = tagsOf(profile.attributes, context.tagsProperty)
  const missing = tags.filter((tag) => !current.includes(tag))
  if (missing.length > 0 || unset.length > 0) {
    await patchProperties(operation, profile.id, {
      ...(missing.length > 0 ? { append: { [context.tagsProperty]: missing } } : {}),
      ...(unset.length > 0 ? { unset } : {}),
    })
  }

  let target = status
  let reread: KlaviyoProfile | undefined
  if (target === undefined) {
    // 201: Klaviyo created the profile just now.
    if (imported.status === 201) target = 'subscribed'
    else {
      reread = await readProfile(operation, profile.id)
      if (marketingOf(reread.attributes)?.consent === 'NEVER_SUBSCRIBED') target = 'subscribed'
    }
  }
  if (target === 'subscribed') {
    await consentJob(operation, 'SUBSCRIBED', email, list ?? defaultListId())
  } else if (target === 'unsubscribed') {
    await consentJob(operation, 'UNSUBSCRIBED', email, list)
  }

  const stored = toContact(reread ?? profile, context, email, list)
  if (!reread) {
    // The import answer predates the PATCH: apply what it changed.
    stored.tags = [...new Set([...(stored.tags ?? []), ...missing])]
    const remaining = Object.entries(stored.properties ?? {}).filter(
      ([key]) => !unset.includes(key),
    )
    stored.properties = Object.fromEntries(remaining)
  }
  if (target) stored.status = target
  return stored
}

/**
 * Reads the profile with this email and its email-marketing consent
 * (`GET /profiles?filter=equals(email,"…")&additional-fields[profile]=subscriptions`).
 * @param context - The provider state.
 * @param email - The contact's email.
 * @param listId - A list whose list-specific unsubscribes count toward the status, if any.
 * @returns The contact, or `null` when no profile has that email.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const getContact = async (
  context: KlaviyoContext,
  email: string,
  listId?: string,
): Promise<MarketingContact | null> => {
  const normalized = normalizeEmail(email)
  const list = optionalListId(listId)
  const profile = await findProfile('getContact', normalized, true)
  return profile ? toContact(profile, context, normalized, list) : null
}

/**
 * Unsubscribes the profile from email marketing
 * (`POST /profile-subscription-bulk-delete-jobs`). Resolves without creating
 * a profile when none has that email.
 * @param _context - The provider state (unused).
 * @param email - The contact's email.
 * @param listId - A list the job names, if any; without one the unsubscribe is account-wide.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const unsubscribeContact = async (
  _context: KlaviyoContext,
  email: string,
  listId?: string,
): Promise<void> => {
  const operation = 'unsubscribeContact'
  const normalized = normalizeEmail(email)
  const list = optionalListId(listId)
  if (!(await findProfile(operation, normalized, false))) return
  await consentJob(operation, 'UNSUBSCRIBED', normalized, list)
}

/**
 * Erases the profile and its personal data (`POST /data-privacy-deletion-jobs`).
 * Resolves when no profile has that email.
 * @param _context - The provider state (unused).
 * @param email - The contact's email.
 * @param listId - Must be omitted: a Klaviyo profile belongs to the whole account.
 * @throws {TypeError} When a `listId` is passed.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const deleteContact = async (
  _context: KlaviyoContext,
  email: string,
  listId?: string,
): Promise<void> => {
  const operation = 'deleteContact'
  const normalized = normalizeEmail(email)
  if (listId !== undefined) {
    throw new TypeError(
      'Klaviyo profiles belong to the whole account: deleteContact() erases the profile ' +
        'everywhere and takes no listId. To stop email from one list, call ' +
        'unsubscribeContact(email, listId).',
    )
  }
  if (!(await findProfile(operation, normalized, false))) return
  // 404: erased concurrently since the lookup — the profile is gone either way.
  await klaviyoRequest({
    operation,
    method: 'POST',
    path: '/data-privacy-deletion-jobs',
    body: {
      data: {
        type: 'data-privacy-deletion-job',
        attributes: { profile: { data: { type: 'profile', attributes: { email: normalized } } } },
      },
    },
    accept: [404],
  })
}

/**
 * Appends tags to, or removes them from, the tags property of an existing
 * profile (`PATCH /profiles/{id}`). Only tags that change are sent.
 * @param context - The provider state.
 * @param operation - `'addTags'` or `'removeTags'`.
 * @param email - The contact's email.
 * @param tags - The tags.
 * @param listId - Validated, then unused: tags belong to the profile, not a list.
 * @returns `false` when no profile has that email, else `true`.
 * @throws {TypeError} When the email, tags or list id are invalid.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
const writeTags = async (
  context: KlaviyoContext,
  operation: 'addTags' | 'removeTags',
  email: string,
  tags: readonly string[],
  listId: string | undefined,
): Promise<boolean> => {
  const normalized = normalizeEmail(email)
  const names = tagList(tags, 'tags')
  optionalListId(listId)
  if (names.length === 0) return true
  const profile = await findProfile(operation, normalized, false)
  if (!profile) return false
  const current = tagsOf(profile.attributes, context.tagsProperty)
  const changed =
    operation === 'addTags'
      ? names.filter((name) => !current.includes(name))
      : names.filter((name) => current.includes(name))
  if (changed.length === 0) return true
  await patchProperties(operation, profile.id, {
    [operation === 'addTags' ? 'append' : 'unappend']: { [context.tagsProperty]: changed },
  })
  return true
}

/**
 * Adds tags to an existing profile's tags property.
 * @param context - The provider state.
 * @param email - The contact's email.
 * @param tags - The tags to add.
 * @param listId - Ignored: tags belong to the profile, not a list.
 * @throws {MarketingContactNotFoundError} When no profile has that email.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const addTags = async (
  context: KlaviyoContext,
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  if (!(await writeTags(context, 'addTags', email, tags, listId))) {
    throw new MarketingContactNotFoundError('addTags')
  }
}

/**
 * Removes tags from a profile's tags property. Resolves when no profile has
 * that email.
 * @param context - The provider state.
 * @param email - The contact's email.
 * @param tags - The tags to remove.
 * @param listId - Ignored: tags belong to the profile, not a list.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const removeTags = async (
  context: KlaviyoContext,
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  await writeTags(context, 'removeTags', email, tags, listId)
}

/**
 * Converts event properties to primitive JSON values.
 * @param properties - The caller's properties.
 * @returns The properties; null / undefined values are left out.
 * @throws {TypeError} When `properties` is not an object or a value is not a primitive or Date.
 */
const eventProperties = (properties: unknown): Record<string, string | number | boolean> => {
  if (properties === undefined) return {}
  if (!isRecord(properties)) throw new TypeError('event.properties must be an object')
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]): [string, string | number | boolean] => {
        if (typeof value === 'string' || typeof value === 'boolean') return [key, value]
        if (typeof value === 'number' && Number.isFinite(value)) return [key, value]
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
          return [key, value.toISOString()]
        }
        throw new TypeError(
          `event.properties.${key} must be a string, finite number, boolean or valid Date`,
        )
      }),
  )
}

/**
 * Records an event (a Klaviyo metric) for an existing profile
 * (`POST /events`), which can trigger Klaviyo flows. `idempotencyKey` is
 * sent as the event's `unique_id`: Klaviyo records only the first event with
 * that id for the profile and metric. Without it a random id is sent, so two
 * calls within the same second are both recorded.
 * @param _context - The provider state (unused).
 * @param event - The contact's email, the metric name and its data.
 * @throws {TypeError} When the event is invalid.
 * @throws {MarketingContactNotFoundError} When no profile has that email.
 * @throws {KlaviyoApiError} When Klaviyo fails.
 */
export const sendEvent = async (_context: KlaviyoContext, event: MarketingEvent): Promise<void> => {
  const operation = 'sendEvent'
  if (!isRecord(event)) throw new TypeError('event must be an object with an email and eventName')
  const email = normalizeEmail(event.email)
  const { eventName, idempotencyKey } = event
  if (typeof eventName !== 'string' || eventName.trim() === '') {
    throw new TypeError('event.eventName must be a non-blank string (the Klaviyo metric name)')
  }
  const properties = eventProperties(event.properties)
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '')
  ) {
    throw new TypeError('event.idempotencyKey must be a non-blank string')
  }

  if (!(await findProfile(operation, email, false))) {
    throw new MarketingContactNotFoundError(operation)
  }
  await klaviyoRequest({
    operation,
    method: 'POST',
    path: '/events',
    body: {
      data: {
        type: 'event',
        attributes: {
          properties,
          metric: { data: { type: 'metric', attributes: { name: eventName } } },
          profile: { data: { type: 'profile', attributes: { email } } },
          unique_id: idempotencyKey ?? randomUUID(),
        },
      },
    },
  })
}
