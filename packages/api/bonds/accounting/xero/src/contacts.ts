/**
 * Xero contacts: `upsertContact()` and `getContact()`.
 *
 * @see https://developer.xero.com/documentation/api/accounting/contacts
 *
 * @module
 */

import type { AccountingContact, AccountingContactInput } from '@molecule/api-accounting'

import {
  invalidResponse,
  validationErrorsOf,
  type XeroCredentials,
  xeroHttpError,
  xeroRequest,
  type XeroResponse,
} from './client.js'
import { isGuid, isRecord, stringOf } from './values.js'

/** How many contacts Xero returns per page. */
const CONTACTS_PAGE_SIZE = 100

/**
 * How many pages of name-search results `upsertContact()` reads looking for
 * an exact name match before it treats the name as new.
 */
export const XERO_CONTACT_SEARCH_MAX_PAGES = 10

/** Xero's validation message when a contact name is already taken. */
const NAME_TAKEN = /already assigned to another contact/i

/**
 * Maps a Xero contact to the core shape.
 * @param raw - One entry of Xero's `Contacts` array.
 * @returns The contact, or `undefined` when the entry has no id or name.
 */
const toContact = (raw: unknown): AccountingContact | undefined => {
  if (!isRecord(raw)) return undefined
  const id = stringOf(raw, 'ContactID')
  const name = raw.Name
  if (!id || typeof name !== 'string') return undefined
  const email = stringOf(raw, 'EmailAddress')
  const taxNumber = stringOf(raw, 'TaxNumber')
  return {
    id,
    name,
    ...(email ? { email } : {}),
    ...(taxNumber ? { taxNumber } : {}),
    ...(typeof raw.IsCustomer === 'boolean' ? { isCustomer: raw.IsCustomer } : {}),
    ...(typeof raw.IsSupplier === 'boolean' ? { isSupplier: raw.IsSupplier } : {}),
  }
}

/**
 * Reads the `Contacts` array of a Xero response.
 * @param operation - The provider operation, for errors.
 * @param response - The response.
 * @returns The raw entries.
 * @throws {XeroApiError} When the body has no `Contacts` array.
 */
const contactsOf = (operation: string, response: XeroResponse): unknown[] => {
  const contacts = isRecord(response.body) ? response.body.Contacts : undefined
  if (!Array.isArray(contacts)) {
    throw invalidResponse(operation, response, 'an object with a Contacts array')
  }
  return contacts
}

/**
 * Reads the single contact a write returned.
 * @param operation - The provider operation, for errors.
 * @param response - The write's response.
 * @returns The contact.
 * @throws {XeroApiError} When the body does not hold a contact.
 */
const writtenContact = (operation: string, response: XeroResponse): AccountingContact => {
  const contact = toContact(contactsOf(operation, response)[0])
  if (!contact) throw invalidResponse(operation, response, 'a Contacts array with the contact')
  return contact
}

/**
 * Normalizes a contact name for matching: trimmed, case-folded.
 * @param name - The name.
 * @returns The comparison key.
 */
const nameKey = (name: string): string => name.trim().toLowerCase()

/**
 * Finds the active contact whose name equals `name` (case-insensitive) with
 * Xero's `searchTerm` search, which also matches first/last names and
 * emails — so every result is compared by exact name.
 * @param name - The trimmed name.
 * @param credentials - Token / tenant overrides.
 * @returns The contact's id, or `undefined` when no active contact has that name.
 */
const findContactIdByName = async (
  name: string,
  credentials: XeroCredentials,
): Promise<string | undefined> => {
  const key = nameKey(name)
  for (let page = 1; page <= XERO_CONTACT_SEARCH_MAX_PAGES; page++) {
    const response = await xeroRequest(
      {
        operation: 'upsertContact',
        method: 'GET',
        path: '/Contacts',
        query: { searchTerm: name, page: String(page), summaryOnly: 'true' },
      },
      credentials,
    )
    const entries = contactsOf('upsertContact', response)
    const matches = entries.filter(
      (entry) => isRecord(entry) && typeof entry.Name === 'string' && nameKey(entry.Name) === key,
    )
    const exact = matches.find((entry) => isRecord(entry) && entry.Name === name) ?? matches[0]
    const id = stringOf(exact, 'ContactID')
    if (id) return id
    if (entries.length < CONTACTS_PAGE_SIZE) return undefined
  }
  return undefined
}

/**
 * Validates `upsertContact()` input and builds the Xero contact fields.
 * @param input - The caller's input.
 * @returns The trimmed name, the id (if any) and the Xero fields to write.
 * @throws {TypeError} When the input is not a contact with a non-empty name.
 */
const contactFields = (
  input: AccountingContactInput,
): { id: string | undefined; name: string; fields: Record<string, unknown> } => {
  if (!isRecord(input)) {
    throw new TypeError('upsertContact needs a contact object such as { name, email }')
  }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) {
    throw new TypeError(
      'upsertContact needs a non-empty name — Xero requires one and matches existing contacts on it',
    )
  }
  if (name.length > 255) throw new TypeError('Xero contact names are at most 255 characters')
  if (input.id !== undefined && !isGuid(input.id)) {
    throw new TypeError(
      `upsertContact id must be a Xero ContactID (a GUID returned by upsertContact or getContact), got ${JSON.stringify(input.id)}`,
    )
  }
  for (const key of ['email', 'taxNumber'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new TypeError(`upsertContact ${key} must be a string`)
    }
  }
  return {
    id: input.id,
    name,
    fields: {
      Name: name,
      ...(input.email === undefined ? {} : { EmailAddress: input.email.trim() }),
      ...(input.taxNumber === undefined ? {} : { TaxNumber: input.taxNumber.trim() }),
    },
  }
}

/**
 * Updates the contact with a known id.
 * @param id - The ContactID.
 * @param fields - The Xero fields to write.
 * @param credentials - Token / tenant overrides.
 * @returns The contact as stored.
 */
const updateContact = async (
  id: string,
  fields: Record<string, unknown>,
  credentials: XeroCredentials,
): Promise<AccountingContact> => {
  const response = await xeroRequest(
    {
      operation: 'upsertContact',
      method: 'POST',
      path: `/Contacts/${encodeURIComponent(id)}`,
      body: { Contacts: [{ ContactID: id, ...fields }] },
    },
    credentials,
  )
  return writtenContact('upsertContact', response)
}

/**
 * Updates the contact with `input.id`; without an id, updates the active
 * contact with the same name (Xero keeps names unique) or creates one. A
 * create that loses a race to a concurrent call with the same name updates
 * the contact that call created.
 *
 * @param input - The contact fields to write.
 * @param credentials - Token / tenant overrides.
 * @returns The contact as stored.
 * @throws {TypeError} When the name is empty or the id is not a ContactID.
 * @throws {XeroApiError} When Xero rejected the write.
 */
export const upsertContact = async (
  input: AccountingContactInput,
  credentials: XeroCredentials,
): Promise<AccountingContact> => {
  const { id, name, fields } = contactFields(input)
  if (id) return updateContact(id, fields, credentials)

  const existingId = await findContactIdByName(name, credentials)
  if (existingId) return updateContact(existingId, fields, credentials)

  const created = await xeroRequest(
    {
      operation: 'upsertContact',
      method: 'PUT',
      path: '/Contacts',
      body: { Contacts: [fields] },
      accept: [400],
    },
    credentials,
  )
  if (created.status !== 400) return writtenContact('upsertContact', created)

  // Only a lost race (the name was taken between the search and the
  // create) is recovered — silently, so it reports no failure telemetry.
  const nameTaken = validationErrorsOf(created.body).some((message) => NAME_TAKEN.test(message))
  const racedId = nameTaken ? await findContactIdByName(name, credentials) : undefined
  if (!racedId) throw xeroHttpError('upsertContact', created)
  return updateContact(racedId, fields, credentials)
}

/**
 * Reads a contact by its ContactID.
 * @param id - The ContactID.
 * @param credentials - Token / tenant overrides.
 * @returns The contact, or `null` when none has that id (or `id` is not a GUID).
 * @throws {XeroApiError} When Xero could not answer.
 */
export const getContact = async (
  id: string,
  credentials: XeroCredentials,
): Promise<AccountingContact | null> => {
  if (!isGuid(id)) return null
  const response = await xeroRequest(
    {
      operation: 'getContact',
      method: 'GET',
      path: `/Contacts/${encodeURIComponent(id)}`,
      accept: [404],
    },
    credentials,
  )
  if (response.status === 404) return null
  const entries = contactsOf('getContact', response)
  if (entries.length === 0) return null
  const contact = toContact(entries[0])
  if (!contact) throw invalidResponse('getContact', response, 'a Contacts array with the contact')
  return contact
}
