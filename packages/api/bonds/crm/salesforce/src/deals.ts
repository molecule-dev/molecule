/**
 * Salesforce deal operations: the `Opportunity` sObject, its contacts as
 * `OpportunityContactRole` records and its company as `AccountId`.
 *
 * @module
 */

import type {
  CrmDeal,
  CrmDealInput,
  CrmListDealsParams,
  CrmListResult,
  CrmPropertyValue,
} from '@molecule/api-crm'

import { errorDetails, salesforceRequest, type SalesforceResponse } from './client.js'
import { failure, invalidResponse, isRecord, SalesforceApiError } from './errors.js'
import {
  CONTACT_ROLES_SUBQUERY,
  createdId,
  DEAL_FIELDS,
  dealSelect,
  fieldValue,
  mappedField,
  pageCursor,
  pageSize,
  type ResolvedOptions,
  toCrmDeal,
  todayUtc,
  toSalesforceDate,
  toSalesforceFields,
} from './mapping.js'
import { nestedRecords, soqlQuery, type SoqlRecord } from './query.js'
import { parseId, requireId, selectList, soqlString } from './soql.js'

const OPPORTUNITY_PATH = '/sobjects/Opportunity'

/** The sObject Collections resource (batched create / delete). */
const COLLECTIONS_PATH = '/composite/sobjects'

/** sObject Collections' maximum records per call. */
const COLLECTION_LIMIT = 200

/** The error code Salesforce reports for the rolled-back siblings of a failed all-or-none item. */
const ROLLED_BACK = 'ALL_OR_NONE_OPERATION_ROLLED_BACK'

/**
 * Splits a list into chunks.
 * @param items - The list.
 * @param size - The chunk size.
 * @returns The chunks.
 */
const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const result: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size))
  }
  return result
}

/**
 * Validates `contactIds` and returns them canonical and de-duplicated.
 * @param value - The caller's list.
 * @returns The 18-character contact ids.
 * @throws {TypeError} When the list is not an array of Contact ids.
 */
const contactIdList = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw new TypeError('contactIds must be an array of Contact ids')
  return [...new Set(value.map((id) => requireId(id, 'Contact', 'contactIds entry')))]
}

/**
 * Converts `companyIds` to the opportunity's single `AccountId`.
 * @param value - The caller's list.
 * @returns The account id, or `null` for an empty list (which clears it).
 * @throws {TypeError} When the list is not an array of at most one Account id.
 */
const accountIdOf = (value: unknown): string | null => {
  if (!Array.isArray(value)) throw new TypeError('companyIds must be an array of Account ids')
  const ids = [...new Set(value.map((id) => requireId(id, 'Account', 'companyIds entry')))]
  if (ids.length > 1) {
    throw new TypeError(
      'a Salesforce opportunity belongs to at most one Account (its AccountId): pass one company id',
    )
  }
  return ids[0] ?? null
}

/**
 * Builds the Opportunity fields of a create or update.
 * @param input - The caller's fields.
 * @param options - The provider options.
 * @returns The wire fields.
 * @throws {TypeError} When a field cannot be sent, or `pipeline` / `currency` is set without a
 *   `fieldMap` entry.
 */
const opportunityFields = (
  input: Partial<CrmDealInput>,
  options: ResolvedOptions,
): Record<string, CrmPropertyValue> => {
  const pipelineField = mappedField(
    input.pipeline,
    options.fieldMap.pipeline,
    'pipeline',
    'deal',
    "'RecordTypeId' when your sales processes are Opportunity record types",
  )
  const currencyField = mappedField(
    input.currency,
    options.fieldMap.currency,
    'currency',
    'deal',
    "'CurrencyIsoCode' in a multi-currency org; a single-currency org records amounts in its own currency",
  )
  const typed: Record<string, CrmPropertyValue | undefined> = {
    [DEAL_FIELDS.name]: input.name,
    [DEAL_FIELDS.stage]: input.stage,
    [DEAL_FIELDS.amount]: input.amount,
    [DEAL_FIELDS.closeDate]: toSalesforceDate(input.closeDate, 'closeDate'),
  }
  if (pipelineField !== undefined) typed[pipelineField] = input.pipeline
  if (currencyField !== undefined) typed[currencyField] = input.currency
  if (input.companyIds !== undefined) typed[DEAL_FIELDS.account] = accountIdOf(input.companyIds)
  return toSalesforceFields(typed, input.properties)
}

/**
 * Reads a deal's contact ids from its contact-role subquery.
 * @param operation - The provider operation, for errors and telemetry.
 * @param record - The Opportunity record.
 * @returns The de-duplicated contact ids.
 */
const contactIdsOf = async (operation: string, record: SoqlRecord): Promise<string[]> => {
  const roles = await nestedRecords(operation, fieldValue(record, 'OpportunityContactRoles'))
  const ids = new Set<string>()
  for (const role of roles) {
    const id = parseId(role.ContactId, 'Contact')
    if (id !== undefined) ids.add(id)
  }
  return [...ids]
}

/**
 * Maps an Opportunity record (with its contact-role subquery) to a deal.
 * @param operation - The provider operation, for errors and telemetry.
 * @param record - The record.
 * @param options - The provider options.
 * @returns The deal.
 * @throws {SalesforceApiError} When the record is not an Opportunity.
 */
const dealFrom = async (
  operation: string,
  record: SoqlRecord,
  options: ResolvedOptions,
): Promise<CrmDeal> => {
  const deal = toCrmDeal(record, await contactIdsOf(operation, record), options)
  if (!deal)
    throw invalidResponse(operation, { status: 200, body: record }, 'an Opportunity record')
  return deal
}

/**
 * Reads a deal by id, with its contact ids.
 * @param operation - The provider operation, for errors and telemetry.
 * @param id - The canonical Opportunity id.
 * @param options - The provider options.
 * @param extra - More fields to read (e.g. the ones just written).
 * @returns The deal, or `null` when no opportunity has that id.
 */
const readDeal = async (
  operation: string,
  id: string,
  options: ResolvedOptions,
  extra: readonly string[] = [],
): Promise<CrmDeal | null> => {
  const soql =
    `SELECT ${selectList(dealSelect(options, extra))}, ${CONTACT_ROLES_SUBQUERY} ` +
    `FROM Opportunity WHERE Id = ${soqlString(id)} LIMIT 1`
  const batch = await soqlQuery(operation, soql)
  const first = batch.records[0]
  return first === undefined ? null : dealFrom(operation, first, options)
}

/**
 * Builds (and reports) the error for a deal that does not exist.
 * @param operation - The provider operation.
 * @param id - The deal id.
 * @returns The error to throw.
 */
const dealNotFound = (operation: string, id: string): SalesforceApiError =>
  failure(
    'SalesforceDealNotFound',
    new SalesforceApiError(`Salesforce has no opportunity ${id}`, {
      operation,
      status: 404,
      errorCode: 'NOT_FOUND',
    }),
  )

/**
 * Checks an sObject Collections answer: one `{ id, success, errors }` per record.
 * @param operation - The provider operation, for errors and telemetry.
 * @param response - The 2xx response.
 * @param count - How many records were sent.
 * @param tolerated - Error codes that count as success (e.g. an already-deleted record).
 * @throws {SalesforceApiError} When an item failed or the body is not a collection result.
 */
const checkCollection = (
  operation: string,
  response: SalesforceResponse,
  count: number,
  tolerated: readonly string[] = [],
): void => {
  const results = response.body
  if (!Array.isArray(results) || results.length !== count || !results.every(isRecord)) {
    throw invalidResponse(operation, response, 'an sObject Collections result')
  }
  const failed = results
    .filter((result) => result.success !== true)
    .map((result) => errorDetails(result.errors))
    .filter((details) => !tolerated.includes(details.errorCode ?? ''))
  if (failed.length === 0) return
  const cause = failed.find((details) => details.errorCode !== ROLLED_BACK) ?? failed[0]
  throw failure(
    'SalesforceCollectionError',
    new SalesforceApiError(
      `Salesforce ${operation} failed to update contact roles` +
        `${cause?.errorCode ? ` (${cause.errorCode})` : ''}` +
        `${cause?.message ? `: ${cause.message.slice(0, 300)}` : ''}`,
      {
        operation,
        status: response.status,
        ...(cause?.errorCode === undefined ? {} : { errorCode: cause.errorCode }),
        ...(cause?.fields === undefined ? {} : { fields: cause.fields }),
        body: response.body,
      },
    ),
  )
}

/**
 * Creates contact roles linking contacts to a deal, all-or-none per batch of 200.
 * @param operation - The provider operation.
 * @param opportunityId - The deal id.
 * @param contactIds - The contacts to link.
 */
const addContactRoles = async (
  operation: string,
  opportunityId: string,
  contactIds: readonly string[],
): Promise<void> => {
  for (const batch of chunks(contactIds, COLLECTION_LIMIT)) {
    const response = await salesforceRequest({
      operation,
      method: 'POST',
      path: COLLECTIONS_PATH,
      body: {
        allOrNone: true,
        records: batch.map((contactId) => ({
          attributes: { type: 'OpportunityContactRole' },
          OpportunityId: opportunityId,
          ContactId: contactId,
        })),
      },
    })
    checkCollection(operation, response, batch.length)
  }
}

/**
 * Deletes contact roles. A role that is already gone counts as deleted.
 * @param operation - The provider operation.
 * @param roleIds - The `OpportunityContactRole` ids.
 */
const removeContactRoles = async (operation: string, roleIds: readonly string[]): Promise<void> => {
  for (const batch of chunks(roleIds, COLLECTION_LIMIT)) {
    const response = await salesforceRequest({
      operation,
      method: 'DELETE',
      path: COLLECTIONS_PATH,
      query: { ids: batch.join(','), allOrNone: 'false' },
    })
    checkCollection(operation, response, batch.length, ['ENTITY_IS_DELETED'])
  }
}

/**
 * Makes a deal's contact roles cover exactly `contactIds`: links the missing
 * contacts first, then removes every role of a contact not in the list, so a
 * failure part-way never leaves the deal with fewer links than either state.
 * @param operation - The provider operation.
 * @param opportunityId - The deal id.
 * @param contactIds - The complete new set of contact ids.
 * @throws {SalesforceApiError} When no opportunity has that id, or a role change failed.
 */
const replaceContactRoles = async (
  operation: string,
  opportunityId: string,
  contactIds: readonly string[],
): Promise<void> => {
  const batch = await soqlQuery(
    operation,
    `SELECT Id, (SELECT Id, ContactId FROM OpportunityContactRoles) FROM Opportunity ` +
      `WHERE Id = ${soqlString(opportunityId)} LIMIT 1`,
  )
  const record = batch.records[0]
  if (record === undefined) throw dealNotFound(operation, opportunityId)
  const roles = await nestedRecords(operation, fieldValue(record, 'OpportunityContactRoles'))
  const wanted = new Set(contactIds)
  const linked = new Set<string>()
  const stale: string[] = []
  for (const role of roles) {
    const roleId = parseId(role.Id, 'OpportunityContactRole')
    const contactId = parseId(role.ContactId, 'Contact')
    if (roleId === undefined || contactId === undefined) {
      throw invalidResponse(operation, { status: 200, body: role }, 'an OpportunityContactRole')
    }
    if (wanted.has(contactId)) linked.add(contactId)
    else stale.push(roleId)
  }
  const missing = contactIds.filter((id) => !linked.has(id))
  if (missing.length > 0) await addContactRoles(operation, opportunityId, missing)
  if (stale.length > 0) await removeContactRoles(operation, stale)
}

/**
 * Creates a deal (an Opportunity), linking `contactIds` as contact roles and
 * the one `companyIds` entry as its Account.
 *
 * Salesforce requires a close date: when `closeDate` is omitted, today's date
 * (UTC) is sent. When linking the contacts fails, the new opportunity is
 * deleted again before the error is thrown.
 *
 * @param input - The deal fields.
 * @param options - The provider options.
 * @returns The created deal, read back with every stored field.
 * @throws {TypeError} When `name` or `stage` is missing, an id is not of the right object, a
 *   field cannot be sent, or `pipeline` / `currency` is set without a `fieldMap` entry.
 * @throws {SalesforceApiError} When Salesforce rejected the write or could not be reached.
 */
export const createDeal = async (
  input: CrmDealInput,
  options: ResolvedOptions,
): Promise<CrmDeal> => {
  if (!isRecord(input)) throw new TypeError('createDeal needs the deal fields')
  for (const key of ['name', 'stage'] as const) {
    if (typeof input[key] !== 'string' || input[key].trim() === '') {
      throw new TypeError(
        `createDeal needs input.${key}: Salesforce requires the opportunity's ` +
          `${key === 'name' ? 'Name' : 'StageName (the stage picklist API value)'}`,
      )
    }
  }
  const fields = opportunityFields(input, options)
  const hasCloseDate = Object.keys(fields).some(
    (key) => key.toLowerCase() === DEAL_FIELDS.closeDate.toLowerCase(),
  )
  if (!hasCloseDate) fields[DEAL_FIELDS.closeDate] = todayUtc()
  const contactIds = input.contactIds === undefined ? [] : contactIdList(input.contactIds)

  const response = await salesforceRequest({
    operation: 'createDeal',
    method: 'POST',
    path: OPPORTUNITY_PATH,
    body: fields,
  })
  const id = createdId('createDeal', response, 'Opportunity')
  if (contactIds.length > 0) {
    try {
      await addContactRoles('createDeal', id, contactIds)
    } catch (error) {
      try {
        await salesforceRequest({
          operation: 'createDeal',
          method: 'DELETE',
          path: `${OPPORTUNITY_PATH}/${id}`,
          accept: [404],
        })
      } catch (_rollbackError) {
        // Intentional: the client already reported the failed rollback to
        // telemetry; the caller needs the original failure, thrown below.
      }
      throw error
    }
  }

  const stored = await readDeal('createDeal', id, options, Object.keys(fields))
  if (!stored) throw dealNotFound('createDeal', id)
  return stored
}

/**
 * Updates a deal. Writes only the fields present in `patch`; `contactIds`
 * replaces the deal's contact roles and `companyIds` (at most one) its Account.
 * @param id - The deal id.
 * @param patch - The fields to change.
 * @param options - The provider options.
 * @returns The deal after the update.
 * @throws {TypeError} When `id` is not an Opportunity id, an id in `patch` is not of the right
 *   object, a field cannot be sent, or `pipeline` / `currency` is set without a `fieldMap` entry.
 * @throws {SalesforceApiError} When no opportunity has that id, or Salesforce rejected the write.
 */
export const updateDeal = async (
  id: string,
  patch: Partial<CrmDealInput>,
  options: ResolvedOptions,
): Promise<CrmDeal> => {
  const dealId = requireId(id, 'Opportunity', 'updateDeal id')
  if (!isRecord(patch)) throw new TypeError('updateDeal needs a patch object')
  const fields = opportunityFields(patch, options)
  const contactIds = patch.contactIds === undefined ? undefined : contactIdList(patch.contactIds)

  if (Object.keys(fields).length > 0) {
    await salesforceRequest({
      operation: 'updateDeal',
      method: 'PATCH',
      path: `${OPPORTUNITY_PATH}/${dealId}`,
      body: fields,
    })
  }
  if (contactIds !== undefined) await replaceContactRoles('updateDeal', dealId, contactIds)

  const stored = await readDeal('updateDeal', dealId, options, Object.keys(fields))
  if (!stored) throw dealNotFound('updateDeal', dealId)
  return stored
}

/**
 * Reads a deal by its Salesforce id, with its contact and company ids.
 * @param id - The deal id.
 * @param options - The provider options.
 * @returns The deal, or `null` when no opportunity has that id (or `id` is not an Opportunity id).
 * @throws {SalesforceApiError} When Salesforce could not be reached or answered with an error.
 */
export const getDeal = async (id: string, options: ResolvedOptions): Promise<CrmDeal | null> => {
  const dealId = parseId(id, 'Opportunity')
  if (dealId === undefined) return null
  return readDeal('getDeal', dealId, options)
}

/**
 * Lists deals one page at a time, ordered by id, optionally only one stage.
 * @param params - Page size (clamped to 1–200, default 100), the previous page's cursor and the
 *   stage's picklist API value.
 * @param options - The provider options.
 * @returns The page and the cursor of the next one.
 * @throws {TypeError} When `cursor` is not a cursor of this list, or `stage` is not a string
 *   without control characters.
 * @throws {SalesforceApiError} When Salesforce could not be reached or answered with an error.
 */
export const listDeals = async (
  params: CrmListDealsParams | undefined,
  options: ResolvedOptions,
): Promise<CrmListResult<CrmDeal>> => {
  const cursor = pageCursor(params?.cursor, 'Opportunity')
  const size = pageSize(params?.limit)
  const conditions: string[] = []
  if (params?.stage !== undefined) conditions.push(`StageName = ${soqlString(params.stage)}`)
  if (cursor !== undefined) conditions.push(`Id > ${soqlString(cursor)}`)
  const soql =
    `SELECT ${selectList(dealSelect(options))}, ${CONTACT_ROLES_SUBQUERY} FROM Opportunity` +
    `${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''} ` +
    `ORDER BY Id ASC LIMIT ${size + 1}`
  const batch = await soqlQuery('listDeals', soql)
  const items: CrmDeal[] = []
  for (const record of batch.records.slice(0, size)) {
    items.push(await dealFrom('listDeals', record, options))
  }
  const last = items[items.length - 1]
  return batch.records.length > size && last !== undefined
    ? { items, nextCursor: last.id }
    : { items }
}
