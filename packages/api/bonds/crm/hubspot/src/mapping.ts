/**
 * Mapping between the core CRM types and HubSpot's object representation.
 *
 * @module
 */

import type { CrmContact, CrmDeal, CrmProperties, CrmPropertyValue } from '@molecule/api-crm'

import { isRecord } from './client.js'

/** HubSpot contact properties behind the typed `CrmContact` fields. */
export const CONTACT_PROPERTY_NAMES = {
  email: 'email',
  firstName: 'firstname',
  lastName: 'lastname',
  phone: 'phone',
  company: 'company',
  lifecycleStage: 'lifecyclestage',
} as const

/** HubSpot deal properties behind the typed `CrmDeal` fields. */
export const DEAL_PROPERTY_NAMES = {
  name: 'dealname',
  stage: 'dealstage',
  pipeline: 'pipeline',
  amount: 'amount',
  currency: 'deal_currency_code',
  closeDate: 'closedate',
} as const

/** Properties every contact read requests. */
export const CONTACT_READ_PROPERTIES: readonly string[] = Object.values(CONTACT_PROPERTY_NAMES)

/** Properties every deal read requests. */
export const DEAL_READ_PROPERTIES: readonly string[] = Object.values(DEAL_PROPERTY_NAMES)

/**
 * HubSpot system properties that duplicate the top-level `id` / `createdAt` /
 * `updatedAt`, kept out of `properties`.
 */
const CONTACT_SYSTEM_PROPERTIES = new Set(['hs_object_id', 'createdate', 'lastmodifieddate'])
const DEAL_SYSTEM_PROPERTIES = new Set(['hs_object_id', 'createdate', 'hs_lastmodifieddate'])

/** A HubSpot record id: the digits of `hs_object_id`. */
const RECORD_ID = /^\d{1,20}$/

/**
 * Whether a value can be a HubSpot record id (digits only). Anything else —
 * an email, a name, a path fragment — cannot name a record, and is never put
 * in a request path.
 * @param id - The value to check.
 * @returns `true` for a string of 1–20 digits.
 */
export const isRecordId = (id: unknown): id is string =>
  typeof id === 'string' && RECORD_ID.test(id)

/**
 * Asserts that a value is a HubSpot record id.
 * @param id - The value to check.
 * @param what - What the id is for, for the message (e.g. `'deleteContact id'`).
 * @throws {TypeError} When the value is not a string of digits.
 */
export function assertRecordId(id: unknown, what: string): asserts id is string {
  if (isRecordId(id)) return
  const hint =
    typeof id === 'string' && id.includes('@')
      ? ' — that looks like an email; look the contact up with findContactByEmail() and use its id'
      : ''
  throw new TypeError(`${what} must be a HubSpot record id (a string of digits)${hint}`)
}

/**
 * Converts a core property value to HubSpot's wire form, where every value is
 * a string and an empty string clears the property.
 * @param key - The property name, for the error message.
 * @param value - The value to send.
 * @returns The wire value.
 * @throws {TypeError} For a non-finite number or a value of an unsupported type.
 */
export const toHubSpotValue = (key: string, value: CrmPropertyValue): string => {
  if (value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`HubSpot property '${key}' must be a finite number`)
    }
    return String(value)
  }
  throw new TypeError(
    `HubSpot property '${key}' must be a string, number, boolean or null (got ${typeof value})`,
  )
}

/**
 * Builds the `properties` object of a HubSpot write: custom properties first,
 * then the typed fields on top (a typed field wins over the same property in
 * `custom`). `undefined` values are left out, so the stored value is kept.
 * @param typed - Typed fields already keyed by HubSpot property name.
 * @param custom - The caller's custom properties.
 * @returns The wire properties.
 * @throws {TypeError} When `custom` is not an object or a value cannot be sent.
 */
export const toHubSpotProperties = (
  typed: Record<string, CrmPropertyValue | undefined>,
  custom: CrmProperties | undefined,
): Record<string, string> => {
  if (custom !== undefined && !isRecord(custom)) {
    throw new TypeError('properties must be an object keyed by HubSpot internal property name')
  }
  const properties: Record<string, string> = {}
  for (const source of [custom ?? {}, typed]) {
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) properties[key] = toHubSpotValue(key, value)
    }
  }
  return properties
}

/**
 * Returns the given property names plus extras, without duplicates.
 * @param base - The always-read properties.
 * @param extras - Additional property names.
 * @returns The combined list.
 */
export const withExtraProperties = (
  base: readonly string[],
  ...extras: ReadonlyArray<readonly string[]>
): string[] => [...new Set([...base, ...extras.flat()])]

/** A HubSpot object reduced to what the mappers read. */
export interface HubSpotRecord {
  /** The record id. */
  id: string
  /** The returned properties (string or `null` each). */
  properties: Record<string, string | null>
  /** Creation timestamp (ISO 8601). */
  createdAt?: string
  /** Last-modified timestamp (ISO 8601). */
  updatedAt?: string
  /** The raw `associations` block, when the read asked for one. */
  associations?: unknown
}

/**
 * Narrows a parsed HubSpot object, or returns `undefined` when it is not one.
 * @param value - The parsed JSON value.
 * @returns The record, or `undefined` when there is no string `id`.
 */
export const toHubSpotRecord = (value: unknown): HubSpotRecord | undefined => {
  if (!isRecord(value) || !isRecordId(value.id)) return undefined
  const properties: Record<string, string | null> = {}
  if (isRecord(value.properties)) {
    for (const [key, raw] of Object.entries(value.properties)) {
      if (typeof raw === 'string' || raw === null) properties[key] = raw
    }
  }
  return {
    id: value.id,
    properties,
    ...(typeof value.createdAt === 'string' ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
    ...(value.associations === undefined ? {} : { associations: value.associations }),
  }
}

/**
 * Collects the properties that have no typed field.
 * @param properties - The record's properties.
 * @param typed - HubSpot names mapped to typed fields.
 * @param system - HubSpot system names to drop.
 * @returns The custom properties, or `undefined` when there are none.
 */
const customProperties = (
  properties: Record<string, string | null>,
  typed: readonly string[],
  system: ReadonlySet<string>,
): CrmProperties | undefined => {
  const entries = Object.entries(properties).filter(
    ([key]) => !typed.includes(key) && !system.has(key),
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/**
 * Reads a non-empty string property.
 * @param properties - The record's properties.
 * @param key - The HubSpot property name.
 * @returns The value, or `undefined` when it is unset or empty.
 */
const text = (properties: Record<string, string | null>, key: string): string | undefined => {
  const value = properties[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Maps a HubSpot contact to a core `CrmContact`.
 * @param record - The HubSpot contact.
 * @returns The contact.
 */
export const toCrmContact = (record: HubSpotRecord): CrmContact => {
  const p = record.properties
  const names = CONTACT_PROPERTY_NAMES
  const email = text(p, names.email)
  const firstName = text(p, names.firstName)
  const lastName = text(p, names.lastName)
  const phone = text(p, names.phone)
  const company = text(p, names.company)
  const lifecycleStage = text(p, names.lifecycleStage)
  const properties = customProperties(p, CONTACT_READ_PROPERTIES, CONTACT_SYSTEM_PROPERTIES)
  return {
    id: record.id,
    ...(email === undefined ? {} : { email }),
    ...(firstName === undefined ? {} : { firstName }),
    ...(lastName === undefined ? {} : { lastName }),
    ...(phone === undefined ? {} : { phone }),
    ...(company === undefined ? {} : { company }),
    ...(lifecycleStage === undefined ? {} : { lifecycleStage }),
    ...(properties === undefined ? {} : { properties }),
    ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
  }
}

/**
 * Maps a HubSpot deal to a core `CrmDeal`.
 * @param record - The HubSpot deal.
 * @param associations - The deal's complete associated contact and company ids.
 * @param associations.contactIds - Associated contact ids.
 * @param associations.companyIds - Associated company ids.
 * @returns The deal.
 */
export const toCrmDeal = (
  record: HubSpotRecord,
  associations: { contactIds: string[]; companyIds: string[] },
): CrmDeal => {
  const p = record.properties
  const names = DEAL_PROPERTY_NAMES
  const pipeline = text(p, names.pipeline)
  const rawAmount = text(p, names.amount)
  const amount = rawAmount === undefined ? undefined : Number(rawAmount)
  const currency = text(p, names.currency)
  const closeDate = text(p, names.closeDate)
  const properties = customProperties(p, DEAL_READ_PROPERTIES, DEAL_SYSTEM_PROPERTIES)
  return {
    id: record.id,
    name: text(p, names.name) ?? '',
    stage: text(p, names.stage) ?? '',
    ...(pipeline === undefined ? {} : { pipeline }),
    ...(amount !== undefined && Number.isFinite(amount) ? { amount } : {}),
    ...(currency === undefined ? {} : { currency }),
    ...(closeDate === undefined ? {} : { closeDate }),
    contactIds: associations.contactIds,
    companyIds: associations.companyIds,
    ...(properties === undefined ? {} : { properties }),
    ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
  }
}

/** HubSpot's maximum page size for object lists. */
export const HUBSPOT_MAX_PAGE_SIZE = 100

/**
 * Clamps a requested page size to HubSpot's range.
 * @param limit - The requested size.
 * @returns An integer from 1 to 100; 100 when `limit` is absent or not a number.
 */
export const pageSize = (limit: number | undefined): number => {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return HUBSPOT_MAX_PAGE_SIZE
  return Math.min(HUBSPOT_MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)))
}

/**
 * Validates a caller's paging cursor.
 * @param cursor - The `nextCursor` of the previous page, if any.
 * @returns The cursor, or `undefined` for the first page.
 * @throws {TypeError} When the cursor is present but not a non-empty string.
 */
export const pageCursor = (cursor: unknown): string | undefined => {
  if (cursor === undefined) return undefined
  if (typeof cursor === 'string' && cursor !== '') return cursor
  throw new TypeError('cursor must be the nextCursor string of the previous page')
}

/**
 * Reads the next-page cursor from a HubSpot `paging` block.
 * @param body - A parsed list or association body.
 * @returns The `paging.next.after` cursor, or `undefined` on the last page.
 */
export const nextAfter = (body: unknown): string | undefined => {
  if (!isRecord(body) || !isRecord(body.paging) || !isRecord(body.paging.next)) return undefined
  const after = body.paging.next.after
  if (typeof after === 'number' && Number.isFinite(after)) return String(after)
  return typeof after === 'string' && after !== '' ? after : undefined
}
