/**
 * Mapping between the core CRM types and Salesforce's `Contact` and
 * `Opportunity` records.
 *
 * @module
 */

import type { CrmContact, CrmDeal, CrmProperties, CrmPropertyValue } from '@molecule/api-crm'

import type { SalesforceResponse } from './client.js'
import { invalidResponse, isRecord } from './errors.js'
import type { SoqlRecord } from './query.js'
import { assertFieldName, parseId, requireId } from './soql.js'
import type { SalesforceCrmProviderOptions, SalesforceFieldMap } from './types.js'

/**
 * Reads the record id from a create response (`{ id, success, errors }`).
 * @param operation - The provider operation, for errors.
 * @param response - The 2xx create response.
 * @param sobject - The object created.
 * @returns The canonical 18-character id.
 * @throws {SalesforceApiError} When the body carries no id of that object.
 */
export const createdId = (
  operation: string,
  response: SalesforceResponse,
  sobject: 'Contact' | 'Opportunity' | 'Task' | 'Note',
): string => {
  const id = isRecord(response.body) ? parseId(response.body.id, sobject) : undefined
  if (id === undefined) throw invalidResponse(operation, response, `a created ${sobject}`)
  return id
}

/** Standard Contact fields behind the typed `CrmContact` fields. */
export const CONTACT_FIELDS = {
  email: 'Email',
  firstName: 'FirstName',
  lastName: 'LastName',
  phone: 'Phone',
} as const

/** Standard Opportunity fields behind the typed `CrmDeal` fields. */
export const DEAL_FIELDS = {
  name: 'Name',
  stage: 'StageName',
  amount: 'Amount',
  closeDate: 'CloseDate',
  account: 'AccountId',
} as const

/** System fields every read selects for the top-level `id` / `createdAt` / `updatedAt`. */
const SYSTEM_FIELDS = ['Id', 'CreatedDate', 'LastModifiedDate'] as const

/**
 * The `LastName` sent when a contact is CREATED without `lastName` —
 * Salesforce requires one, and this is the placeholder its own Web-to-Lead
 * uses. Reads report it as an absent `lastName`, so a contact created from
 * an email alone reads back the way it was written.
 */
export const SALESFORCE_LAST_NAME_PLACEHOLDER = '[not provided]'

/** The relationship path read for `company` when `fieldMap.company` is not set. */
const ACCOUNT_NAME_PATH = 'Account.Name'

/** The deal subquery that lists its contact roles. */
export const CONTACT_ROLES_SUBQUERY = '(SELECT ContactId FROM OpportunityContactRoles)'

/** Salesforce's maximum page size for this bond's lists (one SOQL batch). */
export const SALESFORCE_MAX_PAGE_SIZE = 200

/** The page size when the caller gives none. */
export const SALESFORCE_DEFAULT_PAGE_SIZE = 100

/** Options after validation. */
export interface ResolvedOptions {
  /** The validated field map. */
  fieldMap: Readonly<SalesforceFieldMap>
  /** Extra Contact fields to read. */
  contactFields: readonly string[]
  /** Extra Opportunity fields to read. */
  dealFields: readonly string[]
}

/**
 * Validates provider options.
 * @param options - The caller's options.
 * @returns The validated options.
 * @throws {TypeError} When a field name is not a Salesforce field API name.
 */
export const resolveOptions = (options: SalesforceCrmProviderOptions = {}): ResolvedOptions => {
  if (!isRecord(options)) throw new TypeError('createProvider options must be an object')
  const fieldMap: SalesforceFieldMap = {}
  if (options.fieldMap !== undefined) {
    if (!isRecord(options.fieldMap)) throw new TypeError('fieldMap must be an object')
    for (const key of ['company', 'lifecycleStage', 'pipeline', 'currency'] as const) {
      const value = options.fieldMap[key]
      if (value === undefined) continue
      assertFieldName(value, `fieldMap.${key}`)
      fieldMap[key] = value
    }
  }
  const list = (names: unknown, what: string): string[] => {
    if (names === undefined) return []
    if (!Array.isArray(names)) throw new TypeError(`${what} must be an array of field API names`)
    for (const name of names) assertFieldName(name, `${what} entry`)
    return [...(names as string[])]
  }
  return {
    fieldMap,
    contactFields: list(options.contactFields, 'contactFields'),
    dealFields: list(options.dealFields, 'dealFields'),
  }
}

/**
 * Reads a field from a SOQL record, matching its name case-insensitively
 * (Salesforce answers in the field's own casing, e.g. `Plan_Tier__c` for a
 * selected `plan_tier__c`).
 * @param record - The record.
 * @param name - The field API name.
 * @returns The value, or `undefined` when the record has no such field.
 */
export const fieldValue = (record: SoqlRecord, name: string): unknown => {
  if (name in record) return record[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/**
 * Reads a non-empty string field.
 * @param record - The record.
 * @param name - The field API name.
 * @returns The value, or `undefined` when it is unset, empty or not a string.
 */
const text = (record: SoqlRecord, name: string | undefined): string | undefined => {
  if (name === undefined) return undefined
  const value = fieldValue(record, name)
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Normalizes a Salesforce timestamp (`2026-12-01T10:00:00.000+0000`) to ISO 8601 UTC.
 * @param value - The raw value.
 * @returns The ISO timestamp, the raw text when it does not parse, or `undefined`.
 */
const timestamp = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

/**
 * Collects the fields that have no typed counterpart, keeping only scalar
 * values (relationship objects and compound address / geolocation fields
 * are left out).
 * @param record - The record.
 * @param exclude - Field names (any case) mapped to typed fields or system fields.
 * @returns The custom properties, or `undefined` when there are none.
 */
const customProperties = (
  record: SoqlRecord,
  exclude: readonly string[],
): CrmProperties | undefined => {
  const skip = new Set(['attributes', ...exclude.map((name) => name.toLowerCase())])
  const properties: CrmProperties = {}
  let found = false
  for (const [key, value] of Object.entries(record)) {
    if (skip.has(key.toLowerCase())) continue
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      properties[key] = value
      found = true
    }
  }
  return found ? properties : undefined
}

/**
 * The fields every contact read selects.
 * @param options - The provider options.
 * @param extra - More field names (e.g. the ones just written).
 * @returns The field list (duplicates are dropped by `selectList`).
 */
export const contactSelect = (
  options: ResolvedOptions,
  extra: readonly string[] = [],
): string[] => {
  const { company, lifecycleStage } = options.fieldMap
  return [
    ...SYSTEM_FIELDS,
    ...Object.values(CONTACT_FIELDS),
    company ?? ACCOUNT_NAME_PATH,
    ...(lifecycleStage === undefined ? [] : [lifecycleStage]),
    ...options.contactFields,
    ...extra,
  ]
}

/**
 * The fields every deal read selects (the contact-role subquery is added by the caller).
 * @param options - The provider options.
 * @param extra - More field names (e.g. the ones just written).
 * @returns The field list.
 */
export const dealSelect = (options: ResolvedOptions, extra: readonly string[] = []): string[] => {
  const { pipeline, currency } = options.fieldMap
  return [
    ...SYSTEM_FIELDS,
    ...Object.values(DEAL_FIELDS),
    ...(pipeline === undefined ? [] : [pipeline]),
    ...(currency === undefined ? [] : [currency]),
    ...options.dealFields,
    ...extra,
  ]
}

/**
 * Maps a SOQL Contact record to a core `CrmContact`.
 * @param record - The record.
 * @param options - The provider options.
 * @returns The contact, or `undefined` when the record has no Contact `Id`.
 */
export const toCrmContact = (
  record: SoqlRecord,
  options: ResolvedOptions,
): CrmContact | undefined => {
  const id = parseId(record.Id, 'Contact')
  if (id === undefined) return undefined
  const { company: companyField, lifecycleStage: stageField } = options.fieldMap
  const email = text(record, CONTACT_FIELDS.email)
  const firstName = text(record, CONTACT_FIELDS.firstName)
  const rawLastName = text(record, CONTACT_FIELDS.lastName)
  const lastName = rawLastName === SALESFORCE_LAST_NAME_PLACEHOLDER ? undefined : rawLastName
  const phone = text(record, CONTACT_FIELDS.phone)
  const account = record.Account
  const company =
    companyField === undefined
      ? isRecord(account)
        ? text(account, 'Name')
        : undefined
      : text(record, companyField)
  const lifecycleStage = text(record, stageField)
  const properties = customProperties(record, [
    ...SYSTEM_FIELDS,
    ...Object.values(CONTACT_FIELDS),
    // The Account relationship (selected for `Account.Name`) is never a property.
    'Account',
    ...(companyField === undefined ? [] : [companyField]),
    ...(stageField === undefined ? [] : [stageField]),
  ])
  const createdAt = timestamp(record.CreatedDate)
  const updatedAt = timestamp(record.LastModifiedDate)
  return {
    id,
    ...(email === undefined ? {} : { email }),
    ...(firstName === undefined ? {} : { firstName }),
    ...(lastName === undefined ? {} : { lastName }),
    ...(phone === undefined ? {} : { phone }),
    ...(company === undefined ? {} : { company }),
    ...(lifecycleStage === undefined ? {} : { lifecycleStage }),
    ...(properties === undefined ? {} : { properties }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  }
}

/**
 * Maps a SOQL Opportunity record to a core `CrmDeal`.
 * @param record - The record.
 * @param contactIds - The deal's complete, de-duplicated contact-role contact ids.
 * @param options - The provider options.
 * @returns The deal, or `undefined` when the record has no Opportunity `Id`.
 */
export const toCrmDeal = (
  record: SoqlRecord,
  contactIds: string[],
  options: ResolvedOptions,
): CrmDeal | undefined => {
  const id = parseId(record.Id, 'Opportunity')
  if (id === undefined) return undefined
  const { pipeline: pipelineField, currency: currencyField } = options.fieldMap
  const rawAmount = fieldValue(record, DEAL_FIELDS.amount)
  const amount = typeof rawAmount === 'number' && Number.isFinite(rawAmount) ? rawAmount : undefined
  const pipeline = text(record, pipelineField)
  const currency = text(record, currencyField)
  const closeDate = text(record, DEAL_FIELDS.closeDate)
  const accountId = parseId(fieldValue(record, DEAL_FIELDS.account), 'Account')
  const properties = customProperties(record, [
    ...SYSTEM_FIELDS,
    ...Object.values(DEAL_FIELDS),
    'OpportunityContactRoles',
    ...(pipelineField === undefined ? [] : [pipelineField]),
    ...(currencyField === undefined ? [] : [currencyField]),
  ])
  const createdAt = timestamp(record.CreatedDate)
  const updatedAt = timestamp(record.LastModifiedDate)
  return {
    id,
    name: text(record, DEAL_FIELDS.name) ?? '',
    stage: text(record, DEAL_FIELDS.stage) ?? '',
    ...(pipeline === undefined ? {} : { pipeline }),
    ...(amount === undefined ? {} : { amount }),
    ...(currency === undefined ? {} : { currency }),
    ...(closeDate === undefined ? {} : { closeDate }),
    contactIds,
    companyIds: accountId === undefined ? [] : [accountId],
    ...(properties === undefined ? {} : { properties }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  }
}

/**
 * Converts a core property value to Salesforce's JSON form (Salesforce
 * accepts JSON strings, numbers and booleans natively; `null` clears).
 * @param key - The field name, for the error message.
 * @param value - The value to send.
 * @returns The wire value.
 * @throws {TypeError} For a non-finite number or a value of an unsupported type.
 */
export const toSalesforceValue = (key: string, value: CrmPropertyValue): CrmPropertyValue => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Salesforce field '${key}' must be a finite number`)
    }
    return value
  }
  throw new TypeError(
    `Salesforce field '${key}' must be a string, number, boolean or null (got ${typeof value})`,
  )
}

/**
 * Builds the JSON body of a Salesforce write: custom properties first, then
 * the typed fields on top (a typed field wins over a custom property of the
 * same name, compared case-insensitively). `undefined` values are left out,
 * so the stored value is kept.
 * @param typed - Typed fields already keyed by Salesforce field name.
 * @param custom - The caller's custom properties.
 * @returns The wire fields.
 * @throws {TypeError} When `custom` is not an object, a key is not a field API name (or repeats
 *   another in a different case), or a value cannot be sent.
 */
export const toSalesforceFields = (
  typed: Record<string, CrmPropertyValue | undefined>,
  custom: CrmProperties | undefined,
): Record<string, CrmPropertyValue> => {
  if (custom !== undefined && !isRecord(custom)) {
    throw new TypeError('properties must be an object keyed by Salesforce field API name')
  }
  const byLowerName = new Map<string, [string, CrmPropertyValue]>()
  for (const [key, value] of Object.entries(custom ?? {})) {
    if (value === undefined) continue
    assertFieldName(key, 'properties key')
    const lower = key.toLowerCase()
    if (byLowerName.has(lower)) {
      throw new TypeError(`properties names the field '${key}' twice (field names ignore case)`)
    }
    byLowerName.set(lower, [key, toSalesforceValue(key, value)])
  }
  for (const [key, value] of Object.entries(typed)) {
    if (value === undefined) continue
    byLowerName.set(key.toLowerCase(), [key, toSalesforceValue(key, value)])
  }
  return Object.fromEntries(byLowerName.values())
}

/**
 * Throws when the caller set a core field that this org has no field for.
 * @param value - The caller's value.
 * @param field - The mapped Salesforce field, if any.
 * @param name - The core field name (`'company'`, `'pipeline'`, …).
 * @param object - `'contact'` or `'deal'`, for the message.
 * @param hint - What to map it to.
 * @returns The mapped field name, or `undefined` when the value is absent.
 * @throws {TypeError} When the value is set but no field is mapped.
 */
export const mappedField = (
  value: unknown,
  field: string | undefined,
  name: keyof SalesforceFieldMap,
  object: 'contact' | 'deal',
  hint: string,
): string | undefined => {
  if (value === undefined) return undefined
  if (field !== undefined) return field
  throw new TypeError(
    `Salesforce has no standard ${object} field for '${name}': pass ` +
      `createProvider({ fieldMap: { ${name}: '<Field API name>' } }) (${hint}), or omit '${name}'`,
  )
}

/**
 * Validates a close date and converts it to Salesforce's `YYYY-MM-DD`.
 * A full timestamp keeps the calendar date it was written with.
 * @param value - The caller's date.
 * @param what - What the date is for, for the message.
 * @returns The date, or `undefined` when `value` is absent.
 * @throws {TypeError} When `value` is not an ISO 8601 date or timestamp.
 */
export const toSalesforceDate = (value: unknown, what: string): string | undefined => {
  if (value === undefined) return undefined
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value) : null
  if (match) {
    const [year = '', month = '', day = ''] = match.slice(1)
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
    if (
      date.getUTCFullYear() === Number(year) &&
      date.getUTCMonth() === Number(month) - 1 &&
      date.getUTCDate() === Number(day)
    ) {
      return `${year}-${month}-${day}`
    }
  }
  throw new TypeError(
    `${what} must be an ISO 8601 date such as '2026-12-31' (got ${JSON.stringify(value)})`,
  )
}

/**
 * Today's date in UTC as `YYYY-MM-DD`.
 * @returns The date.
 */
export const todayUtc = (): string => new Date().toISOString().slice(0, 10)

/**
 * Clamps a requested page size to the bond's range.
 * @param limit - The requested size.
 * @returns An integer from 1 to 200; 100 when `limit` is absent or not a number.
 */
export const pageSize = (limit: number | undefined): number => {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return SALESFORCE_DEFAULT_PAGE_SIZE
  return Math.min(SALESFORCE_MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)))
}

/**
 * Validates a caller's paging cursor: the id of the last record of the
 * previous page.
 * @param cursor - The `nextCursor` of the previous page, if any.
 * @param sobject - The object being listed.
 * @returns The id, or `undefined` for the first page.
 * @throws {TypeError} When the cursor is present but is not a cursor of this list.
 */
export const pageCursor = (
  cursor: unknown,
  sobject: 'Contact' | 'Opportunity',
): string | undefined => {
  if (cursor === undefined) return undefined
  try {
    return requireId(cursor, sobject, 'cursor')
  } catch (error) {
    // Reworded: the id-shaped message would invite building a cursor by hand.
    throw new TypeError(
      `cursor must be the nextCursor string of the previous ${sobject === 'Contact' ? 'listContacts' : 'listDeals'} page`,
      { cause: error },
    )
  }
}
