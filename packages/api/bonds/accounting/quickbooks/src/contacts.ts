/**
 * QuickBooks contacts — Customers and Vendors: `upsertContact()` and
 * `getContact()`.
 *
 * QuickBooks keeps customers and vendors in separate lists with separate
 * ids, so the bond's contact ids name the list: `'customer:58'`,
 * `'vendor:12'`.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/customer
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/vendor
 *
 * @module
 */

import type { AccountingContact, AccountingContactInput } from '@molecule/api-accounting'

import {
  entityOf,
  hasFaultCode,
  invalidResponse,
  queryRows,
  QUICKBOOKS_DUPLICATE_NAME_CODE,
  QUICKBOOKS_OBJECT_NOT_FOUND_CODE,
  QUICKBOOKS_STALE_OBJECT_CODE,
  type QuickBooksCredentials,
  quickBooksHttpError,
  quickBooksRequest,
  type QuickBooksResponse,
} from './client.js'
import { quoteQueryLiteral } from './query.js'
import { hasControlCharacter, isRecord, parseTypedId, stringOf, typedId } from './values.js'

/** The longest `DisplayName` QuickBooks stores. */
const MAX_NAME_LENGTH = 500

/** The contact kinds: which QuickBooks list a contact lives in. */
type ContactKind = 'customer' | 'vendor'

/** The contact kinds, for id parsing. */
const CONTACT_KINDS: readonly ContactKind[] = ['customer', 'vendor']

/** How each contact kind maps onto QuickBooks. */
const CONTACT_ENTITIES = {
  customer: { entity: 'Customer', path: '/customer', taxField: 'PrimaryTaxIdentifier' },
  vendor: { entity: 'Vendor', path: '/vendor', taxField: 'TaxIdentifier' },
} as const satisfies Record<ContactKind, { entity: string; path: string; taxField: string }>

/**
 * Maps a QuickBooks Customer or Vendor to the core shape. Tax ids are left
 * out: QuickBooks masks them in responses, and a masked value written back
 * would overwrite the real one.
 * @param kind - Which list the record is from.
 * @param raw - The Customer or Vendor object.
 * @returns The contact, or `undefined` when the record has no id or name.
 */
const toContact = (kind: ContactKind, raw: unknown): AccountingContact | undefined => {
  const id = stringOf(raw, 'Id')
  const name = stringOf(raw, 'DisplayName')
  if (!id || !name) return undefined
  const email = isRecord(raw) ? stringOf(raw.PrimaryEmailAddr, 'Address') : undefined
  return {
    id: typedId(kind, id),
    name,
    ...(email ? { email } : {}),
    isCustomer: kind === 'customer',
    isSupplier: kind === 'vendor',
  }
}

/**
 * Reads the contact a read or write returned.
 * @param operation - The provider operation, for errors.
 * @param kind - Which list the record is from.
 * @param response - The response holding the record.
 * @returns The contact.
 * @throws {QuickBooksApiError} When the body does not hold a contact with an id and name.
 */
const contactOf = (
  operation: string,
  kind: ContactKind,
  response: QuickBooksResponse,
): AccountingContact => {
  const { entity } = CONTACT_ENTITIES[kind]
  const contact = toContact(kind, entityOf(operation, response, entity))
  if (!contact) {
    throw invalidResponse(operation, response, `a ${entity} with an Id and a DisplayName`)
  }
  return contact
}

/**
 * Normalizes a contact name for matching: trimmed, case-folded.
 * @param name - The name.
 * @returns The comparison key.
 */
const nameKey = (name: string): string => name.trim().toLowerCase()

/** What `upsertContact()` writes, validated. */
interface ContactWrite {
  /** Which list the contact belongs in. */
  kind: ContactKind
  /** The QuickBooks `Id` to update, when the caller passed an id. */
  id: string | undefined
  /** The trimmed display name. */
  name: string
  /** The QuickBooks fields to write. */
  fields: Record<string, unknown>
}

/**
 * Works out which list a contact belongs in from its id and flags:
 * `isSupplier: true` (or `isCustomer: false`) means a vendor, anything else
 * a customer; an id's own list wins and must not contradict the flags.
 * @param input - The caller's input.
 * @param idKind - The list named by `input.id`, when it has one.
 * @returns `'customer'` or `'vendor'`.
 * @throws {TypeError} When the flags are not booleans or contradict each other or the id.
 */
const kindOf = (input: AccountingContactInput, idKind: ContactKind | undefined): ContactKind => {
  for (const key of ['isCustomer', 'isSupplier'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      throw new TypeError(`upsertContact ${key} must be a boolean`)
    }
  }
  if (input.isCustomer === true && input.isSupplier === true) {
    throw new TypeError(
      'upsertContact cannot make one QuickBooks contact both a customer and a supplier — QuickBooks ' +
        'keeps customers and vendors in separate lists and names unique across both: upsert the ' +
        'vendor under a different name (e.g. "Acme Ltd (supplier)")',
    )
  }
  const flagged: ContactKind | undefined =
    input.isSupplier === true || input.isCustomer === false
      ? 'vendor'
      : input.isCustomer === true || input.isSupplier === false
        ? 'customer'
        : undefined
  if (idKind && flagged && idKind !== flagged) {
    throw new TypeError(
      `upsertContact id ${JSON.stringify(input.id)} is a QuickBooks ${idKind}, but isCustomer / ` +
        `isSupplier say ${flagged} — leave the flags out when you pass an id`,
    )
  }
  return idKind ?? flagged ?? 'customer'
}

/**
 * Validates `upsertContact()` input and builds the QuickBooks fields.
 * @param input - The caller's input.
 * @returns The list, the id to update (if any), the trimmed name and the fields to write.
 * @throws {TypeError} When the input is not a contact with a valid name, id and fields.
 */
const contactWrite = (input: AccountingContactInput): ContactWrite => {
  if (!isRecord(input)) {
    throw new TypeError('upsertContact needs a contact object such as { name, email }')
  }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) {
    throw new TypeError(
      'upsertContact needs a non-empty name — QuickBooks requires a display name and matches existing contacts on it',
    )
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new TypeError(`QuickBooks display names are at most ${MAX_NAME_LENGTH} characters`)
  }
  if (hasControlCharacter(name)) {
    throw new TypeError(
      'upsertContact name cannot contain control characters (newlines, tabs, …) — QuickBooks rejects them',
    )
  }
  const parsedId = input.id === undefined ? undefined : parseTypedId(input.id, CONTACT_KINDS)
  if (input.id !== undefined && !parsedId) {
    throw new TypeError(
      `upsertContact id must be an id upsertContact or getContact returned, such as 'customer:58' or 'vendor:12', got ${JSON.stringify(input.id)}`,
    )
  }
  const kind = kindOf(input, parsedId?.kind)
  for (const key of ['email', 'taxNumber'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new TypeError(`upsertContact ${key} must be a string`)
    }
  }
  return {
    kind,
    id: parsedId?.id,
    name,
    fields: {
      DisplayName: name,
      ...(input.email === undefined ? {} : { PrimaryEmailAddr: { Address: input.email.trim() } }),
      ...(input.taxNumber === undefined
        ? {}
        : { [CONTACT_ENTITIES[kind].taxField]: input.taxNumber.trim() }),
    },
  }
}

/** A record read by id: the response, and the record unless QuickBooks says it does not exist. */
interface RecordRead {
  /** The response. */
  response: QuickBooksResponse
  /** The raw Customer or Vendor, or `null` when none has the id. */
  raw: Record<string, unknown> | null
}

/**
 * Reads one Customer or Vendor by its QuickBooks `Id`. QuickBooks answers a
 * missing (or deleted) record with a 400 fault coded `610`, or a 404.
 * @param kind - Which list.
 * @param id - The QuickBooks `Id`.
 * @param operation - The provider operation, for errors.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The response and the record (`null` when it does not exist).
 * @throws {QuickBooksApiError} For any other failure.
 */
const readRecord = async (
  kind: ContactKind,
  id: string,
  operation: string,
  credentials: QuickBooksCredentials,
): Promise<RecordRead> => {
  const { entity, path } = CONTACT_ENTITIES[kind]
  const response = await quickBooksRequest(
    { operation, method: 'GET', path: `${path}/${id}`, accept: [400, 404] },
    credentials,
  )
  if (
    response.status === 404 ||
    (response.status === 400 && hasFaultCode(response, QUICKBOOKS_OBJECT_NOT_FOUND_CODE))
  ) {
    return { response, raw: null }
  }
  if (response.status === 400) throw quickBooksHttpError(operation, response)
  return { response, raw: entityOf(operation, response, entity) }
}

/**
 * Reads a Customer or Vendor that must exist (to update it).
 * @param kind - Which list.
 * @param id - The QuickBooks `Id`.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The raw record, with its current `SyncToken`.
 * @throws {QuickBooksApiError} When it does not exist or QuickBooks could not answer.
 */
const requireRecord = async (
  kind: ContactKind,
  id: string,
  credentials: QuickBooksCredentials,
): Promise<Record<string, unknown>> => {
  const { response, raw } = await readRecord(kind, id, 'upsertContact', credentials)
  if (!raw) {
    throw quickBooksHttpError(
      'upsertContact',
      response,
      undefined,
      ` — no QuickBooks ${kind} has id ${typedId(kind, id)} (deleted, or from another company)`,
    )
  }
  return raw
}

/**
 * Finds the active contact in one list whose display name equals `name`
 * (case-insensitive), preferring an exact-case match.
 * @param kind - Which list.
 * @param name - The trimmed name.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The raw record (with its `SyncToken`), or `undefined` when none matches.
 */
const findByName = async (
  kind: ContactKind,
  name: string,
  credentials: QuickBooksCredentials,
): Promise<Record<string, unknown> | undefined> => {
  const { entity } = CONTACT_ENTITIES[kind]
  const rows = await queryRows(
    'upsertContact',
    { entity, where: [`DisplayName = ${quoteQueryLiteral(name)}`] },
    credentials,
  )
  // QuickBooks matched the literal; compare again here so only a record
  // with this exact name (ignoring case) is ever updated.
  const key = nameKey(name)
  const matches = rows.filter(
    (row): row is Record<string, unknown> =>
      isRecord(row) &&
      typeof row.DisplayName === 'string' &&
      nameKey(row.DisplayName) === key &&
      Boolean(stringOf(row, 'Id')),
  )
  return matches.find((row) => row.DisplayName === name) ?? matches[0]
}

/**
 * Sparse-updates a contact (only the fields given change), re-reading it
 * once when QuickBooks says its `SyncToken` is out of date (another write
 * landed in between).
 * @param kind - Which list.
 * @param current - The record as last read (its `Id` and `SyncToken`).
 * @param fields - The QuickBooks fields to write.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The contact as stored.
 * @throws {QuickBooksApiError} When QuickBooks rejected the update.
 */
const updateRecord = async (
  kind: ContactKind,
  current: Record<string, unknown>,
  fields: Record<string, unknown>,
  credentials: QuickBooksCredentials,
): Promise<AccountingContact> => {
  const { path } = CONTACT_ENTITIES[kind]
  const send = (
    record: Record<string, unknown>,
    accept: readonly number[],
  ): Promise<QuickBooksResponse> =>
    quickBooksRequest(
      {
        operation: 'upsertContact',
        method: 'POST',
        path,
        body: { ...fields, Id: record.Id, SyncToken: record.SyncToken, sparse: true },
        accept,
      },
      credentials,
    )

  let response = await send(current, [400])
  if (response.status === 400) {
    if (!hasFaultCode(response, QUICKBOOKS_STALE_OBJECT_CODE)) {
      throw quickBooksHttpError('upsertContact', response)
    }
    const fresh = await requireRecord(kind, String(current.Id), credentials)
    response = await send(fresh, [])
  }
  return contactOf('upsertContact', kind, response)
}

/**
 * Updates the contact with `input.id`; without an id, updates the active
 * customer (or vendor) with the same display name or creates one. A create
 * that loses a race to a concurrent call with the same name updates the
 * contact that call created.
 *
 * @param input - The contact fields to write; `isSupplier: true` makes it a vendor.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The contact as stored.
 * @throws {TypeError} When the name is empty, the id is not a contact id, or the flags conflict.
 * @throws {QuickBooksApiError} When QuickBooks rejected the write (e.g. the
 *   name belongs to a contact in the other list or an employee).
 */
export const upsertContact = async (
  input: AccountingContactInput,
  credentials: QuickBooksCredentials,
): Promise<AccountingContact> => {
  const { kind, id, name, fields } = contactWrite(input)

  if (id) {
    const current = await requireRecord(kind, id, credentials)
    return updateRecord(kind, current, fields, credentials)
  }

  const existing = await findByName(kind, name, credentials)
  if (existing) return updateRecord(kind, existing, fields, credentials)

  const created = await quickBooksRequest(
    {
      operation: 'upsertContact',
      method: 'POST',
      path: CONTACT_ENTITIES[kind].path,
      body: fields,
      accept: [400],
    },
    credentials,
  )
  if (created.status !== 400) return contactOf('upsertContact', kind, created)

  // Only a lost race (the name was taken in this list between the search
  // and the create) is recovered — silently, so it reports no telemetry.
  const nameTaken = hasFaultCode(created, QUICKBOOKS_DUPLICATE_NAME_CODE)
  const raced = nameTaken ? await findByName(kind, name, credentials) : undefined
  if (raced) return updateRecord(kind, raced, fields, credentials)
  throw quickBooksHttpError(
    'upsertContact',
    created,
    undefined,
    nameTaken
      ? ` — QuickBooks display names are unique across customers, vendors and employees, and ` +
          `${JSON.stringify(name)} is taken outside the ${kind} list: use a different name`
      : '',
  )
}

/**
 * Reads a contact by its id (`'customer:58'` or `'vendor:12'`).
 * @param id - The contact id.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The contact, or `null` when none has that id (or `id` is not a contact id).
 * @throws {QuickBooksApiError} When QuickBooks could not answer.
 */
export const getContact = async (
  id: string,
  credentials: QuickBooksCredentials,
): Promise<AccountingContact | null> => {
  const parsed = parseTypedId(id, CONTACT_KINDS)
  if (!parsed) return null
  const { response, raw } = await readRecord(parsed.kind, parsed.id, 'getContact', credentials)
  if (!raw) return null
  return contactOf('getContact', parsed.kind, response)
}
