/**
 * Loops contact and event operations behind the email-marketing interface.
 *
 * Loops' `/contacts/update` and `/events/send` create a contact that does
 * not exist yet. The interface promises that unsubscribing, deleting,
 * removing tags and events never create a contact, so those operations look
 * the contact up (`/contacts/find`) first.
 *
 * @module
 */

import {
  type MarketingContact,
  MarketingContactNotFoundError,
  type MarketingContactStatus,
  type MarketingEvent,
} from '@molecule/api-email-marketing'

import { invalidResponse, isRecord, loopsRequest, type LoopsResponse } from './client.js'

/** Contact fields the interface maps itself; never custom properties or tags. */
const STANDARD_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'email',
  'firstName',
  'lastName',
  'subscribed',
  'mailingLists',
  'optInStatus',
])

/** Loops' built-in text fields: writable through `properties`, never tag names. */
const TEXT_FIELDS: ReadonlySet<string> = new Set(['userId', 'userGroup', 'source'])

/** The longest idempotency key Loops accepts. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 100

/** A value Loops stores in a contact or event property. */
type LoopsValue = string | number | boolean

/** One contact as `/contacts/find` returns it. */
type LoopsContact = Record<string, unknown> & { id: string; email: string }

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
    if (at > 0 && at < normalized.length - 1 && !/\s/.test(normalized)) return normalized
  }
  throw new TypeError('email must be an email address string (e.g. "ada@example.com")')
}

/**
 * Validates an optional mailing list id.
 * @param listId - The caller's list id.
 * @returns The trimmed id, or `undefined` when none was given.
 * @throws {TypeError} When `listId` is given but is not a non-empty string.
 */
const optionalListId = (listId: unknown): string | undefined => {
  if (listId === undefined) return undefined
  if (typeof listId !== 'string' || listId.trim() === '') {
    throw new TypeError(
      'listId must be a Loops mailing list id (Loops → Settings → Lists, click the id to copy ' +
        'it), or omitted',
    )
  }
  return listId.trim()
}

/**
 * Validates tag names. In Loops a tag is a boolean contact property, so a
 * name must not be one of the fields the interface or Loops' text fields use.
 * @param tags - The caller's tags.
 * @param what - The argument name, for the message.
 * @returns The tags without duplicates; empty when `tags` is undefined.
 * @throws {TypeError} When `tags` is not an array of non-blank, non-reserved names.
 */
const tagList = (tags: unknown, what: string): string[] => {
  if (tags === undefined) return []
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string' || tag.trim() === '')) {
    throw new TypeError(
      `${what} must be an array of Loops boolean contact property names (non-blank strings)`,
    )
  }
  for (const tag of tags as string[]) {
    if (STANDARD_FIELDS.has(tag) || TEXT_FIELDS.has(tag)) {
      throw new TypeError(
        `${what} contains '${tag}', a built-in Loops contact field — a tag is a boolean ` +
          'custom property, so pick another name',
      )
    }
  }
  return [...new Set(tags as string[])]
}

/**
 * Converts one property value to a type Loops stores.
 * @param value - The caller's value (not `undefined`).
 * @param name - The property path, for the message.
 * @returns The value (a Date becomes its ISO string).
 * @throws {TypeError} For `null` or a value Loops cannot store.
 */
const toLoopsValue = (value: unknown, name: string): LoopsValue => {
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (value === null) {
    throw new TypeError(
      `${name} is null, but the Loops API cannot clear a property: send '' for a text ` +
        'property, or leave the key out to keep the stored value',
    )
  }
  throw new TypeError(
    `${name} must be a string, finite number, boolean or valid Date (the Loops property types)`,
  )
}

/**
 * Looks a contact up by email (`GET /contacts/find?email=`).
 * @param operation - The provider operation.
 * @param email - The normalized email.
 * @returns The contact record, or `null` when none has that email.
 * @throws {LoopsApiError} When Loops fails or answers with something else than a contact list.
 */
const findContact = async (operation: string, email: string): Promise<LoopsContact | null> => {
  const response = await loopsRequest({
    operation,
    method: 'GET',
    path: '/contacts/find',
    query: { email },
  })
  if (!Array.isArray(response.body)) {
    throw invalidResponse(operation, response, 'a list of contacts')
  }
  for (const record of response.body) {
    if (!isRecord(record) || typeof record.id !== 'string' || typeof record.email !== 'string') {
      throw invalidResponse(operation, response, 'a list of contacts')
    }
    if (record.email.toLowerCase() === email) return record as LoopsContact
  }
  return null
}

/**
 * Writes contact fields (`PUT /contacts/update`). Loops creates the contact
 * when no contact has the email.
 * @param operation - The provider operation.
 * @param body - The email plus the fields to write.
 * @returns The contact's Loops id.
 * @throws {LoopsApiError} When Loops rejects the write.
 */
const updateContact = async (operation: string, body: Record<string, unknown>): Promise<string> => {
  const response = await loopsRequest({ operation, method: 'PUT', path: '/contacts/update', body })
  if (
    !isRecord(response.body) ||
    response.body.success !== true ||
    typeof response.body.id !== 'string'
  ) {
    throw invalidResponse(operation, response, '{ success: true, id }')
  }
  return response.body.id
}

/**
 * Derives the interface status of a Loops contact, for the whole audience
 * or for one mailing list.
 * @param record - The Loops contact.
 * @param listId - The mailing list, if any.
 * @returns The status.
 */
const statusOf = (record: LoopsContact, listId: string | undefined): MarketingContactStatus => {
  if (record.optInStatus === 'pending') return 'pending'
  if (record.subscribed !== true) return 'unsubscribed'
  if (listId === undefined) return 'subscribed'
  return isRecord(record.mailingLists) && record.mailingLists[listId] === true
    ? 'subscribed'
    : 'unsubscribed'
}

/**
 * Maps a Loops contact to the interface's contact. Every non-standard field
 * is a property; every property whose value is `true` is also a tag.
 * @param record - The Loops contact.
 * @param listId - The mailing list the status is for, if any.
 * @returns The contact.
 */
const toContact = (record: LoopsContact, listId: string | undefined): MarketingContact => {
  const contact: MarketingContact = { id: record.id, email: record.email }
  if (typeof record.firstName === 'string' && record.firstName !== '') {
    contact.firstName = record.firstName
  }
  if (typeof record.lastName === 'string' && record.lastName !== '') {
    contact.lastName = record.lastName
  }
  contact.status = statusOf(record, listId)
  const custom = Object.entries(record).filter(([key]) => !STANDARD_FIELDS.has(key))
  contact.tags = custom.filter(([, value]) => value === true).map(([key]) => key)
  contact.properties = Object.fromEntries(custom)
  return contact
}

/**
 * Creates or updates the contact with this email (`PUT /contacts/update`),
 * then reads it back.
 *
 * Without `listId`, `status` sets the audience-wide `subscribed` flag. With
 * `listId`, the contact joins that mailing list (`'subscribed'` also
 * re-enables `subscribed`), or leaves it for `'unsubscribed'`.
 * @param contact - The contact to write.
 * @param listId - A Loops mailing list id, if any.
 * @returns The contact as stored.
 * @throws {TypeError} When the input is invalid or uses `'pending'` / `'cleaned'` / `null`.
 * @throws {LoopsApiError} When Loops rejects the write.
 */
export const upsertContact = async (
  contact: MarketingContact,
  listId?: string,
): Promise<MarketingContact> => {
  const operation = 'upsertContact'
  if (!isRecord(contact)) throw new TypeError('contact must be an object with an email')
  const email = normalizeEmail(contact.email)
  const { status, firstName, lastName, properties } = contact
  if (status === 'pending' || status === 'cleaned') {
    throw new TypeError(
      `Loops cannot set status '${status}': Loops itself marks double opt-in sign-ups pending ` +
        "and stops sending to bounced addresses. Write 'subscribed' or 'unsubscribed'.",
    )
  }
  if (status !== undefined && status !== 'subscribed' && status !== 'unsubscribed') {
    throw new TypeError("contact.status must be 'subscribed' or 'unsubscribed' for Loops")
  }
  const list = optionalListId(listId)
  const tags = tagList(contact.tags, 'contact.tags')
  // Runtime check: callers outside TypeScript (or casting) can pass anything.
  if (properties !== undefined && !isRecord(properties)) {
    throw new TypeError(
      'contact.properties must be an object keyed by Loops contact property name ' +
        '(e.g. { planName: "pro" })',
    )
  }

  // A Map, not an object: property names are caller data (e.g. `__proto__`).
  const custom = new Map<string, LoopsValue>()
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (value === undefined) continue
    if (STANDARD_FIELDS.has(key)) {
      throw new TypeError(
        `contact.properties.${key} is a field the interface writes itself — use the contact's ` +
          'email / firstName / lastName / status / tags, or listId',
      )
    }
    custom.set(key, toLoopsValue(value, `contact.properties.${key}`))
  }
  for (const tag of tags) {
    if (custom.has(tag) && custom.get(tag) !== true) {
      throw new TypeError(
        `contact.tags contains '${tag}', which contact.properties sets to another value`,
      )
    }
    custom.set(tag, true)
  }

  const body: Record<string, unknown> = { email, ...Object.fromEntries(custom) }
  for (const [key, value] of [
    ['firstName', firstName],
    ['lastName', lastName],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'string') throw new TypeError(`contact.${key} must be a string`)
    body[key] = value
  }
  if (list === undefined) {
    if (status !== undefined) body.subscribed = status === 'subscribed'
  } else if (status === 'unsubscribed') {
    body.mailingLists = { [list]: false }
  } else {
    body.mailingLists = { [list]: true }
    if (status === 'subscribed') body.subscribed = true
  }

  const id = await updateContact(operation, body)
  const stored = await findContact(operation, email)
  if (stored) return toContact(stored, list)
  // Loops answered the write but the read missed it: report what was written.
  return {
    id,
    email,
    ...(typeof firstName === 'string' ? { firstName } : {}),
    ...(typeof lastName === 'string' ? { lastName } : {}),
    ...(status ? { status } : {}),
    tags,
    properties: Object.fromEntries(custom),
  }
}

/**
 * Reads the contact with this email (`GET /contacts/find`).
 * @param email - The contact's email.
 * @param listId - A Loops mailing list id: the status is then for that list.
 * @returns The contact, or `null` when none has that email.
 * @throws {LoopsApiError} When Loops fails.
 */
export const getContact = async (
  email: string,
  listId?: string,
): Promise<MarketingContact | null> => {
  const normalized = normalizeEmail(email)
  const list = optionalListId(listId)
  const record = await findContact('getContact', normalized)
  return record ? toContact(record, list) : null
}

/**
 * Stops marketing email: clears `subscribed`, or removes the contact from
 * the mailing list `listId`. Resolves without creating a contact when none
 * has that email.
 * @param email - The contact's email.
 * @param listId - A Loops mailing list id to leave, if any.
 * @throws {LoopsApiError} When Loops fails.
 */
export const unsubscribeContact = async (email: string, listId?: string): Promise<void> => {
  const operation = 'unsubscribeContact'
  const normalized = normalizeEmail(email)
  const list = optionalListId(listId)
  if (!(await findContact(operation, normalized))) return
  await updateContact(operation, {
    email: normalized,
    ...(list === undefined ? { subscribed: false } : { mailingLists: { [list]: false } }),
  })
}

/**
 * Deletes the contact from the Loops audience (`POST /contacts/delete`).
 * Resolves when no contact has that email.
 * @param email - The contact's email.
 * @param listId - Must be omitted: Loops contacts belong to the whole audience.
 * @throws {TypeError} When a `listId` is passed.
 * @throws {LoopsApiError} When Loops fails.
 */
export const deleteContact = async (email: string, listId?: string): Promise<void> => {
  const operation = 'deleteContact'
  const normalized = normalizeEmail(email)
  if (listId !== undefined) {
    throw new TypeError(
      'Loops contacts belong to the whole audience: deleteContact() deletes the contact ' +
        'everywhere and takes no listId. To take a contact off one mailing list, call ' +
        'unsubscribeContact(email, listId).',
    )
  }
  if (!(await findContact(operation, normalized))) return
  // 404: deleted concurrently since the lookup — the contact is gone either way.
  await loopsRequest({
    operation,
    method: 'POST',
    path: '/contacts/delete',
    body: { email: normalized },
    accept: [404],
  })
}

/**
 * Sets tag properties on an existing contact (`PUT /contacts/update`).
 * @param operation - `'addTags'` or `'removeTags'`.
 * @param email - The contact's email.
 * @param tags - The tags.
 * @param listId - Validated, then unused: tags belong to the contact, not a list.
 * @returns `false` when no contact has that email, else `true`.
 * @throws {TypeError} When the email, tags or list id are invalid.
 * @throws {LoopsApiError} When Loops fails.
 */
const writeTags = async (
  operation: 'addTags' | 'removeTags',
  email: string,
  tags: readonly string[],
  listId: string | undefined,
): Promise<boolean> => {
  const normalized = normalizeEmail(email)
  const names = tagList(tags, 'tags')
  optionalListId(listId)
  if (names.length === 0) return true
  if (!(await findContact(operation, normalized))) return false
  await updateContact(operation, {
    email: normalized,
    ...Object.fromEntries(names.map((name) => [name, operation === 'addTags'])),
  })
  return true
}

/**
 * Adds tags (sets those boolean properties to `true`) on an existing contact.
 * @param email - The contact's email.
 * @param tags - The tags to add.
 * @param listId - Ignored: tags belong to the contact, not a list.
 * @throws {MarketingContactNotFoundError} When no contact has that email.
 * @throws {LoopsApiError} When Loops fails.
 */
export const addTags = async (
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  if (!(await writeTags('addTags', email, tags, listId))) {
    throw new MarketingContactNotFoundError('addTags')
  }
}

/**
 * Removes tags (sets those boolean properties to `false`). Resolves when no
 * contact has that email.
 * @param email - The contact's email.
 * @param tags - The tags to remove.
 * @param listId - Ignored: tags belong to the contact, not a list.
 * @throws {LoopsApiError} When Loops fails.
 */
export const removeTags = async (
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  await writeTags('removeTags', email, tags, listId)
}

/**
 * Converts event properties to Loops' event property types.
 * @param properties - The caller's properties.
 * @returns The properties; null / undefined values are left out.
 * @throws {TypeError} When `properties` is not an object or a value is not storable.
 */
const eventProperties = (properties: unknown): Record<string, LoopsValue> => {
  if (properties === undefined) return {}
  if (!isRecord(properties)) throw new TypeError('event.properties must be an object')
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, toLoopsValue(value, `event.properties.${key}`)]),
  )
}

/**
 * Sends an event for an existing contact (`POST /events/send`) to trigger
 * Loops workflows. `idempotencyKey` is sent as the `Idempotency-Key` header:
 * Loops drops a repeat within 24 hours, and the repeat resolves here.
 * @param event - The contact's email, the event name and its data.
 * @throws {TypeError} When the event is invalid.
 * @throws {MarketingContactNotFoundError} When no contact has that email.
 * @throws {LoopsApiError} When Loops fails.
 */
export const sendEvent = async (event: MarketingEvent): Promise<void> => {
  const operation = 'sendEvent'
  if (!isRecord(event)) throw new TypeError('event must be an object with an email and eventName')
  const email = normalizeEmail(event.email)
  const { eventName, idempotencyKey } = event
  if (typeof eventName !== 'string' || eventName.trim() === '') {
    throw new TypeError('event.eventName must be a non-blank string')
  }
  const properties = eventProperties(event.properties)
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' ||
      idempotencyKey === '' ||
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH)
  ) {
    throw new TypeError(
      `event.idempotencyKey must be a string of 1–${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    )
  }

  if (!(await findContact(operation, email))) {
    throw new MarketingContactNotFoundError(operation)
  }
  const response: LoopsResponse = await loopsRequest({
    operation,
    method: 'POST',
    path: '/events/send',
    body: {
      email,
      eventName,
      ...(Object.keys(properties).length > 0 ? { eventProperties: properties } : {}),
    },
    ...(idempotencyKey === undefined
      ? {}
      : { headers: { 'Idempotency-Key': idempotencyKey }, accept: [409] }),
  })
  // 409: this idempotency key was already processed — the event was sent.
  if (response.status === 409) return
  if (!isRecord(response.body) || response.body.success !== true) {
    throw invalidResponse(operation, response, '{ success: true }')
  }
}
