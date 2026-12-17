/**
 * Intercom contact operations: upsert by external id or email, and get by id.
 *
 * @module
 */

import type { SupportContact, UpsertSupportContactInput } from '@molecule/api-support'

import {
  failure,
  firstError,
  IntercomApiError,
  intercomRequest,
  type IntercomResponse,
  invalidResponse,
  isRecord,
  requestIdOf,
} from './client.js'
import { requireId, toContact } from './mapping.js'

/** How many search results `upsertContact()` inspects for a matching contact. */
const SEARCH_PAGE_SIZE = 50

/** Intercom's 409 message names the existing contact: `… already exists with id=<id>`. */
const CONFLICT_ID = /\bid=([A-Za-z0-9_-]{1,128})\b/

/**
 * Reads an optional string field of the upsert input.
 * @param input - The caller's input.
 * @param key - The field.
 * @returns The trimmed value, or `undefined` when absent.
 * @throws {TypeError} When the field is present but not a non-empty string.
 */
const optionalText = (input: Record<string, unknown>, key: string): string | undefined => {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`upsertContact ${key} must be a non-empty string when present`)
  }
  return value.trim()
}

/**
 * Validates the upsert input and builds Intercom's contact body.
 * @param input - The caller's input.
 * @returns The match key and the body to write.
 * @throws {TypeError} When the input has no key or a field has the wrong type.
 */
const contactWrite = (
  input: UpsertSupportContactInput,
): { key: { field: 'external_id' | 'email'; value: string }; body: Record<string, unknown> } => {
  if (!isRecord(input)) throw new TypeError('upsertContact input must be an object')
  const externalId = optionalText(input, 'externalId')
  const email = optionalText(input, 'email')
  const name = optionalText(input, 'name')
  const phone = optionalText(input, 'phone')
  if (input.role !== undefined && input.role !== 'user' && input.role !== 'lead') {
    throw new TypeError("upsertContact role must be 'user' or 'lead'")
  }
  if (input.customAttributes !== undefined && !isRecord(input.customAttributes)) {
    throw new TypeError('upsertContact customAttributes must be an object')
  }
  const key = externalId
    ? { field: 'external_id' as const, value: externalId }
    : email
      ? { field: 'email' as const, value: email }
      : undefined
  if (!key) {
    throw new TypeError(
      'upsertContact needs externalId (your user id) or email to match an existing contact — ' +
        'without one, every call would create a duplicate',
    )
  }
  const body: Record<string, unknown> = {}
  if (input.role !== undefined) body.role = input.role
  if (externalId !== undefined) body.external_id = externalId
  if (email !== undefined) body.email = email
  if (name !== undefined) body.name = name
  if (phone !== undefined) body.phone = phone
  if (input.customAttributes !== undefined) body.custom_attributes = input.customAttributes
  return { key, body }
}

/**
 * Maps a contact response, throwing when the body is not a contact.
 * @param operation - The provider operation.
 * @param response - The response.
 * @returns The contact.
 * @throws {IntercomApiError} When the body is not a contact.
 */
const contactFrom = (operation: string, response: IntercomResponse): SupportContact => {
  const contact = toContact(response.body)
  if (!contact) throw invalidResponse(operation, response, 'a contact')
  return contact
}

/**
 * Finds the existing contact `upsertContact()` should update.
 * @param key - The match key.
 * @param role - The role of the contact to match (email matches only).
 * @returns The contact's id, or `undefined` when none matches.
 * @throws {IntercomApiError} When the search fails.
 */
const findExisting = async (
  key: { field: 'external_id' | 'email'; value: string },
  role: 'user' | 'lead',
): Promise<string | undefined> => {
  const response = await intercomRequest({
    operation: 'upsertContact',
    method: 'POST',
    path: '/contacts/search',
    body: {
      query: { field: key.field, operator: '=', value: key.value },
      pagination: { per_page: SEARCH_PAGE_SIZE },
    },
  })
  const data = isRecord(response.body) ? response.body.data : undefined
  if (!Array.isArray(data)) throw invalidResponse('upsertContact', response, 'a contact list')
  const contacts = data.map(toContact).filter((c): c is SupportContact => c !== undefined)
  const match =
    key.field === 'external_id'
      ? contacts.find((c) => c.externalId === key.value)
      : contacts.find(
          (c) => c.email?.toLowerCase() === key.value.toLowerCase() && (c.role ?? 'user') === role,
        )
  return match?.id
}

/**
 * Updates a contact by id.
 * @param id - The contact id.
 * @param body - The fields to write.
 * @returns The contact after the update.
 * @throws {IntercomApiError} When Intercom rejects the update.
 */
const updateContact = async (id: string, body: Record<string, unknown>): Promise<SupportContact> =>
  contactFrom(
    'upsertContact',
    await intercomRequest({
      operation: 'upsertContact',
      method: 'PUT',
      path: `/contacts/${encodeURIComponent(id)}`,
      body,
    }),
  )

/**
 * Creates the contact, or updates the existing contact with the same
 * `externalId` (or, without one, the same email and role).
 *
 * Searches first; when no contact matches it creates one, and when Intercom
 * answers the create with a 409 (the contact exists but search had not
 * indexed it yet) it updates the contact the 409 names.
 *
 * @param input - The contact fields; `externalId` or `email` is required.
 * @returns The contact as stored in Intercom.
 * @throws {TypeError} When the input has no key or a field has the wrong type.
 * @throws {IntercomApiError} When Intercom rejects a call.
 */
export const upsertContact = async (input: UpsertSupportContactInput): Promise<SupportContact> => {
  const { key, body } = contactWrite(input)
  const role = input.role ?? 'user'
  const existingId = await findExisting(key, role)
  if (existingId) return updateContact(existingId, body)

  const created = await intercomRequest({
    operation: 'upsertContact',
    method: 'POST',
    path: '/contacts',
    body: { ...body, role },
    accept: [409],
  })
  if (created.status !== 409) return contactFrom('upsertContact', created)

  const { code, message } = firstError(created.body)
  const conflictId = message?.match(CONFLICT_ID)?.[1]
  if (!conflictId) {
    throw failure(
      'IntercomHttp409',
      new IntercomApiError(
        `Intercom API error 409${code ? ` (${code})` : ''} during upsertContact` +
          `${message ? `: ${message.slice(0, 300)}` : ''}`,
        {
          operation: 'upsertContact',
          status: 409,
          code,
          requestId: requestIdOf(created.body),
          body: created.body,
        },
      ),
    )
  }
  return updateContact(conflictId, body)
}

/**
 * Reads a contact by its Intercom id.
 *
 * @param id - The contact id.
 * @returns The contact, or `null` when Intercom has no contact with that id.
 * @throws {TypeError} When `id` is not an Intercom id.
 * @throws {IntercomApiError} When Intercom could not answer.
 */
export const getContact = async (id: string): Promise<SupportContact | null> => {
  const contactId = requireId(id, 'getContact id')
  const response = await intercomRequest({
    operation: 'getContact',
    method: 'GET',
    path: `/contacts/${encodeURIComponent(contactId)}`,
    accept: [404],
  })
  if (response.status === 404) return null
  return contactFrom('getContact', response)
}
