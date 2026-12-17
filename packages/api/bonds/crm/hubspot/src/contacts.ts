/**
 * HubSpot contact operations (`/crm/v3/objects/contacts`).
 *
 * @module
 */

import type { CrmContact, CrmContactInput, CrmListParams, CrmListResult } from '@molecule/api-crm'

import {
  failure,
  HubSpotApiError,
  hubspotRequest,
  type HubSpotResponse,
  invalidResponse,
  isRecord,
} from './client.js'
import {
  assertRecordId,
  CONTACT_PROPERTY_NAMES,
  CONTACT_READ_PROPERTIES,
  isRecordId,
  nextAfter,
  pageCursor,
  pageSize,
  toCrmContact,
  toHubSpotProperties,
  toHubSpotRecord,
  withExtraProperties,
} from './mapping.js'

const CONTACTS_PATH = '/crm/v3/objects/contacts'

/**
 * Normalizes an email the way HubSpot stores it (trimmed, lower-case).
 * @param email - The raw email.
 * @returns The normalized email ('' when blank).
 */
const normalizeEmail = (email: string): string => email.trim().toLowerCase()

/**
 * Maps a single-object response to a contact.
 * @param operation - The provider operation, for errors.
 * @param response - The 2xx response.
 * @returns The contact.
 * @throws {HubSpotApiError} When the body is not a HubSpot object.
 */
const contactFrom = (operation: string, response: HubSpotResponse): CrmContact => {
  const record = toHubSpotRecord(response.body)
  if (!record) throw invalidResponse(operation, response, 'a contact')
  return toCrmContact(record)
}

/**
 * Reads a contact by id or by a unique property.
 * @param operation - The provider operation, for errors and telemetry.
 * @param key - The contact id, or the value of `idProperty`.
 * @param properties - The properties to read.
 * @param idProperty - The unique property `key` is a value of (e.g. `'email'`).
 * @returns The contact, or `null` when HubSpot answers 404.
 */
const readContact = async (
  operation: string,
  key: string,
  properties: readonly string[],
  idProperty?: string,
): Promise<CrmContact | null> => {
  const response = await hubspotRequest({
    operation,
    method: 'GET',
    path: `${CONTACTS_PATH}/${encodeURIComponent(key)}`,
    query: { properties: properties.join(','), idProperty },
    accept: [404],
  })
  return response.status === 404 ? null : contactFrom(operation, response)
}

/**
 * Updates the contact whose primary email is `email`.
 * @param email - The normalized email.
 * @param properties - The wire properties to write.
 * @returns The response; status 404 when no contact has that email.
 */
const patchByEmail = (
  email: string,
  properties: Record<string, string>,
): Promise<HubSpotResponse> =>
  hubspotRequest({
    operation: 'upsertContact',
    method: 'PATCH',
    path: `${CONTACTS_PATH}/${encodeURIComponent(email)}`,
    query: { idProperty: 'email' },
    body: { properties },
    accept: [404],
  })

/**
 * Reads the record id from a write response.
 * @param response - The 2xx write response.
 * @returns The contact id.
 * @throws {HubSpotApiError} When the body carries no id.
 */
const writtenId = (response: HubSpotResponse): string => {
  const record = toHubSpotRecord(response.body)
  if (!record) throw invalidResponse('upsertContact', response, 'a contact')
  return record.id
}

/**
 * Creates the contact, or updates the existing contact with the same email.
 *
 * Updates by email first (`PATCH …/contacts/{email}?idProperty=email`); on a
 * 404 it creates the contact; on a 409 (a concurrent call created it first)
 * it updates by email again. The contact is then read back so the result
 * carries every stored field, not only the ones written.
 *
 * @param input - The fields to write; `email` is required.
 * @param extraProperties - Custom properties to read back besides the ones written.
 * @returns The contact as stored.
 * @throws {TypeError} When `input.email` is missing or blank, or a property value cannot be sent.
 * @throws {HubSpotApiError} When HubSpot rejected the write or could not be reached.
 */
export const upsertContact = async (
  input: CrmContactInput,
  extraProperties: readonly string[] = [],
): Promise<CrmContact> => {
  if (!isRecord(input) || typeof input.email !== 'string' || input.email.trim() === '') {
    throw new TypeError(
      'upsertContact needs input.email: HubSpot matches the existing contact by email, so a ' +
        'contact without one would be created again on every call',
    )
  }
  const email = normalizeEmail(input.email)
  const names = CONTACT_PROPERTY_NAMES
  const properties = toHubSpotProperties(
    {
      [names.email]: email,
      [names.firstName]: input.firstName,
      [names.lastName]: input.lastName,
      [names.phone]: input.phone,
      [names.company]: input.company,
      [names.lifecycleStage]: input.lifecycleStage,
    },
    input.properties,
  )

  let response = await patchByEmail(email, properties)
  if (response.status === 404) {
    response = await hubspotRequest({
      operation: 'upsertContact',
      method: 'POST',
      path: CONTACTS_PATH,
      body: { properties },
      accept: [409],
    })
    if (response.status === 409) {
      response = await patchByEmail(email, properties)
      if (response.status === 404) {
        throw failure(
          'HubSpotEmailConflict',
          new HubSpotApiError(
            'HubSpot refused to create the contact because the email is taken (409), but no ' +
              "contact has it as its primary email — it is likely another contact's secondary email",
            { operation: 'upsertContact', status: 409, category: 'CONFLICT', body: response.body },
          ),
        )
      }
    }
  }

  const id = writtenId(response)
  const readBack = withExtraProperties(
    CONTACT_READ_PROPERTIES,
    extraProperties,
    Object.keys(input.properties ?? {}),
  )
  const stored = await readContact('upsertContact', id, readBack)
  if (!stored) {
    throw failure(
      'HubSpotContactVanished',
      new HubSpotApiError(`HubSpot contact ${id} was written but could not be read back`, {
        operation: 'upsertContact',
        status: 404,
      }),
    )
  }
  return stored
}

/**
 * Reads a contact by its HubSpot id.
 * @param id - The contact id.
 * @param extraProperties - Custom properties to read into `properties`.
 * @returns The contact, or `null` when no contact has that id (or `id` is not a record id).
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const getContact = async (
  id: string,
  extraProperties: readonly string[] = [],
): Promise<CrmContact | null> => {
  if (!isRecordId(id)) return null
  return readContact(
    'getContact',
    id,
    withExtraProperties(CONTACT_READ_PROPERTIES, extraProperties),
  )
}

/**
 * Reads a contact by its primary email (case-insensitive), through the
 * read-after-write consistent `GET …/contacts/{email}?idProperty=email` —
 * not the search endpoint, which indexes new contacts seconds late.
 * @param email - The email to look up.
 * @param extraProperties - Custom properties to read into `properties`.
 * @returns The contact, or `null` when none has that email (or `email` is blank).
 * @throws {TypeError} When `email` is not a string.
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const findContactByEmail = async (
  email: string,
  extraProperties: readonly string[] = [],
): Promise<CrmContact | null> => {
  if (typeof email !== 'string') throw new TypeError('findContactByEmail needs an email string')
  const normalized = normalizeEmail(email)
  if (normalized === '') return null
  return readContact(
    'findContactByEmail',
    normalized,
    withExtraProperties(CONTACT_READ_PROPERTIES, extraProperties),
    'email',
  )
}

/**
 * Deletes (archives) a contact by its HubSpot id. Resolves when the contact
 * is gone, including when it never existed.
 * @param id - The contact id.
 * @throws {TypeError} When `id` is not a HubSpot record id (e.g. an email).
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const deleteContact = async (id: string): Promise<void> => {
  assertRecordId(id, 'deleteContact id')
  await hubspotRequest({
    operation: 'deleteContact',
    method: 'DELETE',
    path: `${CONTACTS_PATH}/${id}`,
    accept: [404],
  })
}

/**
 * Lists contacts one page at a time.
 * @param params - Page size (clamped to 1–100, default 100) and the previous page's cursor.
 * @param extraProperties - Custom properties to read into `properties`.
 * @returns The page and the cursor of the next one.
 * @throws {TypeError} When `cursor` is not a non-empty string.
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const listContacts = async (
  params: CrmListParams = {},
  extraProperties: readonly string[] = [],
): Promise<CrmListResult<CrmContact>> => {
  const response = await hubspotRequest({
    operation: 'listContacts',
    method: 'GET',
    path: CONTACTS_PATH,
    query: {
      limit: String(pageSize(params.limit)),
      after: pageCursor(params.cursor),
      properties: withExtraProperties(CONTACT_READ_PROPERTIES, extraProperties).join(','),
    },
  })
  const results = isRecord(response.body) ? response.body.results : undefined
  if (!Array.isArray(results)) throw invalidResponse('listContacts', response, 'a contact list')
  const items = results.map((result) => {
    const record = toHubSpotRecord(result)
    if (!record) throw invalidResponse('listContacts', response, 'a contact list')
    return toCrmContact(record)
  })
  const nextCursor = nextAfter(response.body)
  return nextCursor === undefined ? { items } : { items, nextCursor }
}
