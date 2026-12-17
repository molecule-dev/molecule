/**
 * Salesforce contact operations (the `Contact` sObject).
 *
 * @module
 */

import type {
  CrmContact,
  CrmContactInput,
  CrmListParams,
  CrmListResult,
  CrmPropertyValue,
} from '@molecule/api-crm'

import { errorDetails, httpFailure, salesforceRequest } from './client.js'
import { failure, invalidResponse, isRecord, SalesforceApiError } from './errors.js'
import {
  CONTACT_FIELDS,
  contactSelect,
  createdId,
  mappedField,
  pageCursor,
  pageSize,
  type ResolvedOptions,
  SALESFORCE_LAST_NAME_PLACEHOLDER,
  toCrmContact,
  toSalesforceFields,
} from './mapping.js'
import { soqlQuery } from './query.js'
import { parseId, requireId, selectList, soqlString } from './soql.js'

const CONTACT_PATH = '/sobjects/Contact'

/**
 * The order that picks one contact among several sharing an email — the
 * oldest — so `upsertContact()` and `findContactByEmail()` always agree.
 */
const OLDEST_FIRST = 'ORDER BY CreatedDate ASC, Id ASC'

/**
 * Normalizes an email (trimmed, lower-case). SOQL compares it
 * case-insensitively either way; storing it lower-case keeps it consistent.
 * @param email - The raw email.
 * @returns The normalized email ('' when blank).
 */
const normalizeEmail = (email: string): string => email.trim().toLowerCase()

/**
 * Reads the first contact matching a SOQL condition.
 * @param operation - The provider operation, for errors and telemetry.
 * @param where - The condition; every value in it must come from `soql.ts`.
 * @param options - The provider options.
 * @param extra - More fields to read (e.g. the ones just written).
 * @returns The contact, or `null` when none matches.
 * @throws {SalesforceApiError} When Salesforce rejects the query or answers unreadably.
 */
const readContact = async (
  operation: string,
  where: string,
  options: ResolvedOptions,
  extra: readonly string[] = [],
): Promise<CrmContact | null> => {
  const soql =
    `SELECT ${selectList(contactSelect(options, extra))} FROM Contact ` +
    `WHERE ${where} ${OLDEST_FIRST} LIMIT 1`
  const batch = await soqlQuery(operation, soql)
  const first = batch.records[0]
  if (first === undefined) return null
  const contact = toCrmContact(first, options)
  if (!contact) {
    throw invalidResponse(operation, { status: 200, body: first }, 'a Contact record')
  }
  return contact
}

/**
 * Finds the id of the oldest contact with this primary email.
 * @param email - The normalized email.
 * @returns The contact id, or `undefined` when none has it.
 * @throws {SalesforceApiError} When Salesforce rejects the query or answers unreadably.
 */
const contactIdByEmail = async (email: string): Promise<string | undefined> => {
  const batch = await soqlQuery(
    'upsertContact',
    `SELECT Id FROM Contact WHERE Email = ${soqlString(email)} ${OLDEST_FIRST} LIMIT 1`,
  )
  const first = batch.records[0]
  if (first === undefined) return undefined
  const id = parseId(first.Id, 'Contact')
  if (id === undefined) {
    throw invalidResponse('upsertContact', { status: 200, body: first }, 'a Contact record')
  }
  return id
}

/**
 * Updates a contact by id.
 * @param id - The contact id.
 * @param fields - The wire fields.
 * @returns `true` when updated; `false` when the contact no longer exists.
 */
const patchContact = async (
  id: string,
  fields: Record<string, CrmPropertyValue>,
): Promise<boolean> => {
  const response = await salesforceRequest({
    operation: 'upsertContact',
    method: 'PATCH',
    path: `${CONTACT_PATH}/${id}`,
    body: fields,
    accept: [404],
  })
  return response.status !== 404
}

/**
 * Creates the contact, or updates the existing contact with the same email.
 *
 * Looks the email up with SOQL (`Email = '…'`, case-insensitive; the oldest
 * match wins) and updates that contact, or creates one. A create that an
 * org's duplicate rule blocks (`DUPLICATES_DETECTED`) looks the email up
 * again and updates the match. The contact is then read back so the result
 * carries every stored field, not only the ones written.
 *
 * @param input - The fields to write; `email` is required.
 * @param options - The provider options.
 * @returns The contact as stored.
 * @throws {TypeError} When `input.email` is missing or blank, a field cannot be sent, or
 *   `company` / `lifecycleStage` is set without a `fieldMap` entry.
 * @throws {SalesforceApiError} When Salesforce rejected the write or could not be reached.
 */
export const upsertContact = async (
  input: CrmContactInput,
  options: ResolvedOptions,
): Promise<CrmContact> => {
  if (!isRecord(input) || typeof input.email !== 'string' || input.email.trim() === '') {
    throw new TypeError(
      'upsertContact needs input.email: the contact is matched by email, so a contact ' +
        'without one would be created again on every call',
    )
  }
  const email = normalizeEmail(input.email)
  // Validates the email for SOQL before any request is made.
  soqlString(email)
  const companyField = mappedField(
    input.company,
    options.fieldMap.company,
    'company',
    'contact',
    "a custom text field such as 'Company__c'; to link an Account instead, set properties: { AccountId }",
  )
  const stageField = mappedField(
    input.lifecycleStage,
    options.fieldMap.lifecycleStage,
    'lifecycleStage',
    'contact',
    "a custom picklist such as 'Lifecycle_Stage__c'",
  )
  const typed: Record<string, CrmPropertyValue | undefined> = {
    [CONTACT_FIELDS.email]: email,
    [CONTACT_FIELDS.firstName]: input.firstName,
    [CONTACT_FIELDS.lastName]: input.lastName,
    [CONTACT_FIELDS.phone]: input.phone,
  }
  if (companyField !== undefined) typed[companyField] = input.company
  if (stageField !== undefined) typed[stageField] = input.lifecycleStage
  const fields = toSalesforceFields(typed, input.properties)

  let id = await contactIdByEmail(email)
  if (id !== undefined && !(await patchContact(id, fields))) id = undefined
  if (id === undefined) {
    const hasLastName = Object.keys(fields).some(
      (key) => key.toLowerCase() === CONTACT_FIELDS.lastName.toLowerCase(),
    )
    const response = await salesforceRequest({
      operation: 'upsertContact',
      method: 'POST',
      path: CONTACT_PATH,
      body: hasLastName
        ? fields
        : { [CONTACT_FIELDS.lastName]: SALESFORCE_LAST_NAME_PLACEHOLDER, ...fields },
      accept: [400],
    })
    if (response.status === 400) {
      // A duplicate rule blocked the create: another call created the contact
      // first, or the rule matched it on email. Update that contact instead.
      const raced =
        errorDetails(response.body).errorCode === 'DUPLICATES_DETECTED'
          ? await contactIdByEmail(email)
          : undefined
      if (raced === undefined || !(await patchContact(raced, fields))) {
        throw httpFailure('upsertContact', response)
      }
      id = raced
    } else {
      id = createdId('upsertContact', response, 'Contact')
    }
  }

  const stored = await readContact(
    'upsertContact',
    `Id = ${soqlString(id)}`,
    options,
    Object.keys(fields),
  )
  if (!stored) {
    throw failure(
      'SalesforceContactVanished',
      new SalesforceApiError(`Salesforce contact ${id} was written but could not be read back`, {
        operation: 'upsertContact',
        status: 404,
        errorCode: 'NOT_FOUND',
      }),
    )
  }
  return stored
}

/**
 * Reads a contact by its Salesforce id.
 * @param id - The contact id (15 or 18 characters).
 * @param options - The provider options.
 * @returns The contact, or `null` when no contact has that id (or `id` is not a Contact id).
 * @throws {SalesforceApiError} When Salesforce could not be reached or answered with an error.
 */
export const getContact = async (
  id: string,
  options: ResolvedOptions,
): Promise<CrmContact | null> => {
  const contactId = parseId(id, 'Contact')
  if (contactId === undefined) return null
  return readContact('getContact', `Id = ${soqlString(contactId)}`, options)
}

/**
 * Reads the oldest contact with this primary email (case-insensitive),
 * through SOQL — consistent the moment a write returns.
 * @param email - The email to look up.
 * @param options - The provider options.
 * @returns The contact, or `null` when none has that email (or `email` is blank).
 * @throws {TypeError} When `email` is not a string or contains a control character.
 * @throws {SalesforceApiError} When Salesforce could not be reached or answered with an error.
 */
export const findContactByEmail = async (
  email: string,
  options: ResolvedOptions,
): Promise<CrmContact | null> => {
  if (typeof email !== 'string') throw new TypeError('findContactByEmail needs an email string')
  const normalized = normalizeEmail(email)
  if (normalized === '') return null
  return readContact('findContactByEmail', `Email = ${soqlString(normalized)}`, options)
}

/**
 * Deletes a contact by its Salesforce id (it moves to the Recycle Bin).
 * Resolves when the contact is gone, including when it never existed.
 * @param id - The contact id.
 * @throws {TypeError} When `id` is not a Salesforce Contact id (e.g. an email).
 * @throws {SalesforceApiError} When Salesforce could not be reached or refused the delete.
 */
export const deleteContact = async (id: string): Promise<void> => {
  const contactId = requireId(id, 'Contact', 'deleteContact id')
  await salesforceRequest({
    operation: 'deleteContact',
    method: 'DELETE',
    path: `${CONTACT_PATH}/${contactId}`,
    accept: [404],
  })
}

/**
 * Lists contacts one page at a time, ordered by id.
 * @param params - Page size (clamped to 1–200, default 100) and the previous page's cursor.
 * @param options - The provider options.
 * @returns The page and the cursor of the next one.
 * @throws {TypeError} When `cursor` is not a cursor of this list.
 * @throws {SalesforceApiError} When Salesforce could not be reached or answered with an error.
 */
export const listContacts = async (
  params: CrmListParams | undefined,
  options: ResolvedOptions,
): Promise<CrmListResult<CrmContact>> => {
  const cursor = pageCursor(params?.cursor, 'Contact')
  const size = pageSize(params?.limit)
  const soql =
    `SELECT ${selectList(contactSelect(options))} FROM Contact` +
    `${cursor === undefined ? '' : ` WHERE Id > ${soqlString(cursor)}`} ` +
    `ORDER BY Id ASC LIMIT ${size + 1}`
  const batch = await soqlQuery('listContacts', soql)
  const items = batch.records.slice(0, size).map((record) => {
    const contact = toCrmContact(record, options)
    if (!contact) {
      throw invalidResponse('listContacts', { status: 200, body: record }, 'a Contact record')
    }
    return contact
  })
  const last = items[items.length - 1]
  return batch.records.length > size && last !== undefined
    ? { items, nextCursor: last.id }
    : { items }
}
