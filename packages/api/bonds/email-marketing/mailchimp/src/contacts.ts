/**
 * Mailchimp audience-member operations behind the email-marketing interface.
 *
 * @module
 */

import {
  type MarketingContact,
  MarketingContactNotFoundError,
  type MarketingContactStatus,
  type MarketingEvent,
} from '@molecule/api-email-marketing'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  failure,
  invalidResponse,
  isRecord,
  MailchimpApiError,
  mailchimpRequest,
  type MailchimpResponse,
  requireApiKey,
  resolveBaseUrl,
  responseError,
  stringOf,
  subscriberHash,
} from './client.js'
import type { MailchimpDeleteMode } from './types.js'

/** State one provider instance shares across its operations. */
export interface MailchimpContext {
  /**
   * Audiences already seen to exist, keyed by API root and audience id. A
   * 404 from a member route of a known audience means the member is
   * missing; for an unknown one the audience is checked first.
   */
  readonly knownLists: Set<string>
  /** How `deleteContact()` removes a member. */
  readonly deleteMode: MailchimpDeleteMode
}

/** The statuses Mailchimp accepts on write. */
const STATUSES: readonly MarketingContactStatus[] = [
  'subscribed',
  'unsubscribed',
  'pending',
  'cleaned',
]

/** Mailchimp's member-tags endpoint returns at most this many tags per page. */
const TAG_PAGE_SIZE = 1000

/**
 * Validates and normalizes an email: trimmed and lower-cased, as Mailchimp's
 * subscriber hash requires.
 * @param email - The caller's email.
 * @returns The normalized email.
 * @throws {TypeError} When the value is not an email address string.
 */
const normalizeEmail = (email: unknown): string => {
  if (typeof email === 'string') {
    const normalized = email.trim().toLowerCase()
    const at = normalized.indexOf('@')
    if (at > 0 && at < normalized.length - 1 && !/\s/.test(normalized)) return normalized
  }
  throw new TypeError('email must be an email address string (e.g. "ada@example.com")')
}

/**
 * Resolves the audience: the caller's `listId`, else `MAILCHIMP_LIST_ID`.
 * The API key is checked first so a fresh install is told about it first.
 * @param listId - The caller's audience id, if any.
 * @returns The audience id.
 * @throws {TypeError} When `listId` is given but is not a non-empty string.
 * @throws {Error} A tagged config-missing error when no key or no audience is configured.
 */
const resolveListId = (listId: unknown): string => {
  if (listId !== undefined && (typeof listId !== 'string' || listId.trim() === '')) {
    throw new TypeError(
      'listId must be a Mailchimp Audience ID (Audience → Settings → Audience name and ' +
        'defaults), or omitted to use MAILCHIMP_LIST_ID',
    )
  }
  requireApiKey()
  if (typeof listId === 'string') return listId.trim()
  const fromEnv = process.env.MAILCHIMP_LIST_ID?.trim()
  if (!fromEnv) throw configNotConfiguredError('MAILCHIMP_LIST_ID', 'Email marketing')
  return fromEnv
}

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
 * The path of a member in an audience.
 * @param listId - The audience id.
 * @param email - The normalized email.
 * @returns The member path below the API root.
 */
const memberPath = (listId: string, email: string): string =>
  `/lists/${encodeURIComponent(listId)}/members/${subscriberHash(email)}`

/**
 * The cache key of an audience: one audience id per API root.
 * @param listId - The audience id.
 * @returns The key.
 */
const listKey = (listId: string): string => `${resolveBaseUrl(requireApiKey())} ${listId}`

/**
 * Called after a member route answered 404. A wrong audience id also
 * answers 404 there, so the audience is checked (once per provider) before
 * the 404 is read as "no such member" — a misconfigured `MAILCHIMP_LIST_ID`
 * must never make unsubscribes and deletes silently do nothing.
 * @param context - The provider state.
 * @param operation - The provider operation.
 * @param listId - The audience id.
 * @throws {MailchimpApiError} When the audience does not exist.
 */
const assertListExists = async (
  context: MailchimpContext,
  operation: string,
  listId: string,
): Promise<void> => {
  const key = listKey(listId)
  if (context.knownLists.has(key)) return
  const response = await mailchimpRequest({
    operation,
    method: 'GET',
    path: `/lists/${encodeURIComponent(listId)}`,
    query: { fields: 'id' },
    accept: [404],
  })
  if (response.status === 404) {
    throw failure(
      'MailchimpListNotFound',
      new MailchimpApiError(
        `Mailchimp audience "${listId}" does not exist (${operation}). Set MAILCHIMP_LIST_ID ` +
          '(or pass listId) to the Audience ID from Mailchimp → Audience → Settings → ' +
          'Audience name and defaults — not the audience name.',
        {
          operation,
          status: 404,
          title: stringOf(response.body, 'title'),
          detail: stringOf(response.body, 'detail'),
          instance: stringOf(response.body, 'instance'),
          body: response.body,
        },
      ),
    )
  }
  context.knownLists.add(key)
}

/**
 * Records that an audience exists (a member route of it answered 2xx).
 * @param context - The provider state.
 * @param listId - The audience id.
 */
const rememberList = (context: MailchimpContext, listId: string): void => {
  context.knownLists.add(listKey(listId))
}

/**
 * Maps Mailchimp's member status to the interface's.
 * @param status - Mailchimp's status.
 * @returns The interface status, or `undefined` for an unknown value.
 */
const toStatus = (status: unknown): MarketingContactStatus | undefined => {
  switch (status) {
    case 'subscribed':
    case 'unsubscribed':
    case 'pending':
    case 'cleaned':
      return status
    // A transactional contact never opted in to marketing and an archived
    // one was removed: neither receives marketing email.
    case 'transactional':
    case 'archived':
      return 'unsubscribed'
    default:
      return undefined
  }
}

/**
 * Reads tag names from Mailchimp's `[{ id, name }]` list.
 * @param tags - The list from a response.
 * @returns The names.
 */
const tagNames = (tags: unknown): string[] =>
  Array.isArray(tags)
    ? tags.flatMap((tag) => (isRecord(tag) && typeof tag.name === 'string' ? [tag.name] : []))
    : []

/**
 * Reads every tag of a member through the member-tags endpoint (a member
 * read embeds at most 50).
 * @param operation - The provider operation.
 * @param path - The member path.
 * @returns Every tag name.
 * @throws {MailchimpApiError} When Mailchimp fails or answers with something else than a tag page.
 */
const readAllTags = async (operation: string, path: string): Promise<string[]> => {
  const names: string[] = []
  for (;;) {
    const response = await mailchimpRequest({
      operation,
      method: 'GET',
      path: `${path}/tags`,
      query: { count: String(TAG_PAGE_SIZE), offset: String(names.length) },
    })
    const page = response.body
    if (!isRecord(page) || !Array.isArray(page.tags)) {
      throw invalidResponse(operation, response, 'a page of member tags')
    }
    names.push(...tagNames(page.tags))
    const total = typeof page.total_items === 'number' ? page.total_items : names.length
    if (page.tags.length < TAG_PAGE_SIZE || names.length >= total) return names
  }
}

/**
 * Maps a Mailchimp member to a contact, reading the full tag list when the
 * member has more tags than the read embedded.
 * @param operation - The provider operation.
 * @param response - The member response.
 * @param path - The member path.
 * @returns The contact.
 * @throws {MailchimpApiError} When the body is not a member.
 */
const toContact = async (
  operation: string,
  response: MailchimpResponse,
  path: string,
): Promise<MarketingContact> => {
  const member = response.body
  if (
    !isRecord(member) ||
    typeof member.id !== 'string' ||
    typeof member.email_address !== 'string'
  ) {
    throw invalidResponse(operation, response, 'a Mailchimp audience member')
  }
  const { FNAME, LNAME, ...properties } = isRecord(member.merge_fields) ? member.merge_fields : {}
  const contact: MarketingContact = { id: member.id, email: member.email_address }
  if (typeof FNAME === 'string' && FNAME !== '') contact.firstName = FNAME
  if (typeof LNAME === 'string' && LNAME !== '') contact.lastName = LNAME
  const status = toStatus(member.status)
  if (status) contact.status = status
  const tags = tagNames(member.tags)
  contact.tags =
    typeof member.tags_count === 'number' && member.tags_count > tags.length
      ? await readAllTags(operation, path)
      : tags
  contact.properties = properties
  return contact
}

/**
 * Builds the merge fields of a write: `properties` (null → `''`, which
 * clears the field; undefined skipped), then `FNAME` / `LNAME` from the
 * typed fields, which win over the same keys in `properties`.
 * @param contact - The caller's contact.
 * @returns The merge fields.
 * @throws {TypeError} When `properties` is not an object or a name is not a string.
 */
const toMergeFields = (contact: MarketingContact): Record<string, unknown> => {
  const { properties, firstName, lastName } = contact
  // Runtime check: callers outside TypeScript (or casting) can pass anything.
  if (properties !== undefined && !isRecord(properties)) {
    throw new TypeError(
      'contact.properties must be an object keyed by Mailchimp merge tag (e.g. { PLAN: "pro" })',
    )
  }
  // A Map, not an object: merge tags are caller data (e.g. `__proto__`).
  const fields = new Map<string, unknown>()
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (value !== undefined) fields.set(key, value === null ? '' : value)
  }
  for (const [key, value, what] of [
    ['FNAME', firstName, 'firstName'],
    ['LNAME', lastName, 'lastName'],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'string') throw new TypeError(`contact.${what} must be a string`)
    fields.set(key, value)
  }
  return Object.fromEntries(fields)
}

/**
 * Creates or updates the member with this email in the audience
 * (`PUT /lists/{list_id}/members/{subscriber_hash}`), then adds `tags`.
 * @param context - The provider state.
 * @param contact - The contact to write.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @returns The member as stored.
 * @throws {TypeError} When the input is invalid.
 * @throws {MailchimpApiError} When Mailchimp rejects the write or the audience does not exist.
 */
export const upsertContact = async (
  context: MailchimpContext,
  contact: MarketingContact,
  listId?: string,
): Promise<MarketingContact> => {
  const operation = 'upsertContact'
  if (!isRecord(contact)) throw new TypeError('contact must be an object with an email')
  const email = normalizeEmail(contact.email)
  const status = contact.status
  if (status !== undefined && !STATUSES.includes(status)) {
    throw new TypeError(`contact.status must be one of ${STATUSES.join(', ')}`)
  }
  const tags = tagList(contact.tags, 'contact.tags')
  const mergeFields = toMergeFields(contact)
  const list = resolveListId(listId)
  const path = memberPath(list, email)

  const response = await mailchimpRequest({
    operation,
    method: 'PUT',
    path,
    // A write from a sign-up flow must not fail because someone marked an
    // audience field "required" in Mailchimp's form builder.
    query: { skip_merge_validation: 'true' },
    body: {
      email_address: email,
      status_if_new: status ?? 'subscribed',
      ...(status ? { status } : {}),
      ...(Object.keys(mergeFields).length > 0 ? { merge_fields: mergeFields } : {}),
    },
    accept: [404],
  })
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    throw responseError(operation, response)
  }
  rememberList(context, list)
  const stored = await toContact(operation, response, path)

  if (tags.length > 0) {
    // The member PUT has no tags field; tags go through the tags endpoint.
    await mailchimpRequest({
      operation,
      method: 'POST',
      path: `${path}/tags`,
      body: { tags: tags.map((name) => ({ name, status: 'active' })) },
    })
    stored.tags = [...new Set([...(stored.tags ?? []), ...tags])]
  }
  return stored
}

/**
 * Reads the member with this email (`GET /lists/{list_id}/members/{subscriber_hash}`).
 * @param context - The provider state.
 * @param email - The member's email.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @returns The member, or `null` when none (or an archived one) has that email.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const getContact = async (
  context: MailchimpContext,
  email: string,
  listId?: string,
): Promise<MarketingContact | null> => {
  const operation = 'getContact'
  const normalized = normalizeEmail(email)
  const list = resolveListId(listId)
  const path = memberPath(list, normalized)
  const response = await mailchimpRequest({
    operation,
    method: 'GET',
    path,
    query: { exclude_fields: '_links' },
    accept: [404],
  })
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    return null
  }
  rememberList(context, list)
  if (isRecord(response.body) && response.body.status === 'archived') return null
  return toContact(operation, response, path)
}

/**
 * Sets the member's status to `unsubscribed` (`PATCH …/members/{subscriber_hash}`).
 * Resolves without creating a member when none has that email.
 * @param context - The provider state.
 * @param email - The member's email.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const unsubscribeContact = async (
  context: MailchimpContext,
  email: string,
  listId?: string,
): Promise<void> => {
  const operation = 'unsubscribeContact'
  const normalized = normalizeEmail(email)
  const list = resolveListId(listId)
  const response = await mailchimpRequest({
    operation,
    method: 'PATCH',
    path: memberPath(list, normalized),
    body: { status: 'unsubscribed' },
    accept: [404],
  })
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    return
  }
  rememberList(context, list)
}

/**
 * Archives the member (`DELETE …/members/{subscriber_hash}`), or erases it
 * (`POST …/actions/delete-permanent`) with `deleteMode: 'permanent'`.
 * Resolves when no member has that email.
 * @param context - The provider state.
 * @param email - The member's email.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const deleteContact = async (
  context: MailchimpContext,
  email: string,
  listId?: string,
): Promise<void> => {
  const operation = 'deleteContact'
  const normalized = normalizeEmail(email)
  const list = resolveListId(listId)
  const path = memberPath(list, normalized)
  const response = await mailchimpRequest(
    context.deleteMode === 'permanent'
      ? { operation, method: 'POST', path: `${path}/actions/delete-permanent`, accept: [404] }
      : { operation, method: 'DELETE', path, accept: [404] },
  )
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    return
  }
  rememberList(context, list)
}

/**
 * Marks tags active or inactive on a member (`POST …/members/{subscriber_hash}/tags`).
 * @param context - The provider state.
 * @param operation - `'addTags'` or `'removeTags'`.
 * @param email - The member's email.
 * @param tags - The tags.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @returns Whether a member has that email (`true` when there was nothing to
 *   write), and the audience used.
 * @throws {TypeError} When the email or tags are invalid.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
const writeTags = async (
  context: MailchimpContext,
  operation: 'addTags' | 'removeTags',
  email: string,
  tags: readonly string[],
  listId: string | undefined,
): Promise<{ found: boolean; list: string }> => {
  const normalized = normalizeEmail(email)
  const names = tagList(tags, 'tags')
  const list = resolveListId(listId)
  if (names.length === 0) return { found: true, list }
  const response = await mailchimpRequest({
    operation,
    method: 'POST',
    path: `${memberPath(list, normalized)}/tags`,
    body: {
      tags: names.map((name) => ({
        name,
        status: operation === 'addTags' ? 'active' : 'inactive',
      })),
    },
    accept: [404],
  })
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    return { found: false, list }
  }
  rememberList(context, list)
  return { found: true, list }
}

/**
 * Adds tags to an existing member. Mailchimp creates a tag the first time
 * it is used.
 * @param context - The provider state.
 * @param email - The member's email.
 * @param tags - The tags to add.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @throws {MarketingContactNotFoundError} When no member has that email.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const addTags = async (
  context: MailchimpContext,
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  const { found, list } = await writeTags(context, 'addTags', email, tags, listId)
  if (!found) throw new MarketingContactNotFoundError('addTags', list)
}

/**
 * Removes tags from a member. Resolves when no member has that email.
 * @param context - The provider state.
 * @param email - The member's email.
 * @param tags - The tags to remove.
 * @param listId - The audience; defaults to `MAILCHIMP_LIST_ID`.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const removeTags = async (
  context: MailchimpContext,
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  await writeTags(context, 'removeTags', email, tags, listId)
}

/**
 * Converts event properties to Mailchimp's string map.
 * @param properties - The caller's properties.
 * @returns The properties as strings; null / undefined values are left out.
 * @throws {TypeError} When `properties` is not an object or a value is not a primitive or Date.
 */
const eventProperties = (properties: unknown): Record<string, string> => {
  if (properties === undefined) return {}
  if (!isRecord(properties)) throw new TypeError('event.properties must be an object')
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, eventText(value, key)]),
  )
}

/**
 * Converts one event property value to text.
 * @param value - The caller's value (not null or undefined).
 * @param key - The property name, for the message.
 * @returns The text.
 * @throws {TypeError} When the value is not a string, finite number, boolean, bigint or valid Date.
 */
const eventText = (value: unknown, key: string): string => {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  throw new TypeError(
    `event.properties.${key} must be a string, finite number, boolean or valid Date — ` +
      'Mailchimp event properties are text',
  )
}

/**
 * Records an event on an existing member of the default audience
 * (`POST …/members/{subscriber_hash}/events`), which can trigger Mailchimp
 * customer journeys. Mailchimp has no idempotency key: `idempotencyKey` is
 * validated but not sent.
 * @param context - The provider state.
 * @param event - The member's email, the event name (2–30 characters) and its data.
 * @throws {TypeError} When the event is invalid.
 * @throws {MarketingContactNotFoundError} When no member has that email.
 * @throws {MailchimpApiError} When Mailchimp fails or the audience does not exist.
 */
export const sendEvent = async (
  context: MailchimpContext,
  event: MarketingEvent,
): Promise<void> => {
  const operation = 'sendEvent'
  if (!isRecord(event)) throw new TypeError('event must be an object with an email and eventName')
  const email = normalizeEmail(event.email)
  const name = event.eventName
  if (typeof name !== 'string' || name.length < 2 || name.length > 30) {
    throw new TypeError('event.eventName must be a string of 2–30 characters for Mailchimp')
  }
  const properties = eventProperties(event.properties)
  if (
    event.idempotencyKey !== undefined &&
    (typeof event.idempotencyKey !== 'string' || event.idempotencyKey === '')
  ) {
    throw new TypeError('event.idempotencyKey must be a non-empty string')
  }
  const list = resolveListId(undefined)
  const response = await mailchimpRequest({
    operation,
    method: 'POST',
    path: `${memberPath(list, email)}/events`,
    body: { name, ...(Object.keys(properties).length > 0 ? { properties } : {}) },
    accept: [404],
  })
  if (response.status === 404) {
    await assertListExists(context, operation, list)
    throw new MarketingContactNotFoundError(operation, list)
  }
  rememberList(context, list)
}
