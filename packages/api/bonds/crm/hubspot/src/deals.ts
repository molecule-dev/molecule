/**
 * HubSpot deal operations (`/crm/v3/objects/deals`) and their contact /
 * company associations (`/crm/v4/…/associations`).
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
  DEAL_PROPERTY_NAMES,
  DEAL_READ_PROPERTIES,
  type HubSpotRecord,
  isRecordId,
  nextAfter,
  pageCursor,
  pageSize,
  toCrmDeal,
  toHubSpotProperties,
  toHubSpotRecord,
  withExtraProperties,
} from './mapping.js'

const DEALS_PATH = '/crm/v3/objects/deals'

/** The objects a deal is associated with through the core's `contactIds` / `companyIds`. */
export type DealAssociationTarget = 'contacts' | 'companies'

/**
 * HubSpot's default (`HUBSPOT_DEFINED`) association type ids from a deal:
 * deal → contact is 3, deal → company is 5.
 */
export const DEAL_ASSOCIATION_TYPE_IDS: Readonly<Record<DealAssociationTarget, number>> = {
  contacts: 3,
  companies: 5,
}

/** Page size for association reads (HubSpot's v4 maximum). */
const ASSOCIATION_PAGE_SIZE = 500

/** The association ids of one deal. */
interface DealAssociations {
  contactIds: string[]
  companyIds: string[]
}

/**
 * Validates and de-duplicates a list of record ids.
 * @param ids - The caller's list.
 * @param what - The field name, for the message.
 * @returns The ids, each once, in their first order.
 * @throws {TypeError} When the list is not an array of HubSpot record ids.
 */
const idList = (ids: unknown, what: string): string[] => {
  if (!Array.isArray(ids)) throw new TypeError(`${what} must be an array of HubSpot record ids`)
  for (const id of ids) assertRecordId(id, `each of ${what}`)
  return [...new Set(ids as string[])]
}

/**
 * Validates a required, non-empty text field.
 * @param value - The value.
 * @param what - The field name, for the message.
 * @returns The value.
 * @throws {TypeError} When the value is not a non-empty string.
 */
const requiredText = (value: unknown, what: string): string => {
  if (typeof value === 'string' && value.trim() !== '') return value
  throw new TypeError(`${what} must be a non-empty string`)
}

/**
 * Builds the wire properties of a deal write from typed fields and custom properties.
 * @param fields - The typed deal fields (absent ones are left untouched).
 * @returns The wire properties.
 */
const dealProperties = (fields: Partial<CrmDealInput>): Record<string, string> => {
  const names = DEAL_PROPERTY_NAMES
  const typed: Record<string, CrmPropertyValue | undefined> = {
    [names.name]: fields.name,
    [names.stage]: fields.stage,
    [names.pipeline]: fields.pipeline,
    [names.amount]: fields.amount,
    [names.currency]: fields.currency,
    [names.closeDate]: fields.closeDate,
  }
  return toHubSpotProperties(typed, fields.properties)
}

/**
 * Reads the associated ids from a v4 association list body.
 * @param body - A parsed v4 association list (`{ results: [{ toObjectId }] }`) or batch result.
 * @param key - The array to read (`'results'` for a list, `'to'` for a batch result).
 * @returns The ids, or `undefined` when the body is not an association list.
 */
const v4Ids = (body: unknown, key: 'results' | 'to'): string[] | undefined => {
  const entries = isRecord(body) ? body[key] : undefined
  if (!Array.isArray(entries)) return undefined
  const ids: string[] = []
  for (const entry of entries) {
    const id = isRecord(entry) ? entry.toObjectId : undefined
    if (typeof id === 'number' && Number.isSafeInteger(id)) ids.push(String(id))
    else if (isRecordId(id)) ids.push(id)
    else return undefined
  }
  return ids
}

/**
 * Lists every object of one type associated with a deal, following pages.
 * @param operation - The provider operation, for errors and telemetry.
 * @param dealId - The deal id.
 * @param target - The associated object type.
 * @returns The associated ids, each once.
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
const listAssociations = async (
  operation: string,
  dealId: string,
  target: DealAssociationTarget,
): Promise<string[]> => {
  const ids = new Set<string>()
  const seen = new Set<string>()
  let after: string | undefined
  do {
    const response = await hubspotRequest({
      operation,
      method: 'GET',
      path: `/crm/v4/objects/deals/${dealId}/associations/${target}`,
      query: { limit: String(ASSOCIATION_PAGE_SIZE), after },
    })
    const page = v4Ids(response.body, 'results')
    if (!page) throw invalidResponse(operation, response, 'an association list')
    for (const id of page) ids.add(id)
    after = nextAfter(response.body)
    if (after !== undefined) {
      if (seen.has(after))
        throw invalidResponse(operation, response, 'a paging cursor it moves past')
      seen.add(after)
    }
  } while (after !== undefined)
  return [...ids]
}

/**
 * Resolves a deal's associations from the v3 `associations` block a read
 * returned, completing a list HubSpot paged through the v4 list endpoint.
 * @param operation - The provider operation, for errors and telemetry.
 * @param record - The deal read with `associations=contacts,companies`.
 * @returns The complete associated contact and company ids.
 */
const embeddedAssociations = async (
  operation: string,
  record: HubSpotRecord,
): Promise<DealAssociations> => {
  const resolve = async (target: DealAssociationTarget): Promise<string[]> => {
    const block = isRecord(record.associations) ? record.associations[target] : undefined
    if (block === undefined) return []
    if (nextAfter(block) !== undefined) return listAssociations(operation, record.id, target)
    const results = isRecord(block) ? block.results : undefined
    if (!Array.isArray(results)) return listAssociations(operation, record.id, target)
    const ids = new Set<string>()
    for (const result of results) {
      const id = isRecord(result) ? result.id : undefined
      if (!isRecordId(id)) return listAssociations(operation, record.id, target)
      ids.add(id)
    }
    return [...ids]
  }
  const [contactIds, companyIds] = await Promise.all([resolve('contacts'), resolve('companies')])
  return { contactIds, companyIds }
}

/**
 * Reads the associations of many deals at once (`POST
 * /crm/v4/associations/deals/{target}/batch/read`). Deals without any are
 * reported by HubSpot as per-input errors (HTTP 207) and resolve `[]`.
 * @param operation - The provider operation, for errors and telemetry.
 * @param dealIds - The deal ids.
 * @param target - The associated object type.
 * @returns Each deal's associated ids.
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
const batchAssociations = async (
  operation: string,
  dealIds: string[],
  target: DealAssociationTarget,
): Promise<Map<string, string[]>> => {
  const byDeal = new Map<string, string[]>(dealIds.map((id) => [id, []]))
  const response = await hubspotRequest({
    operation,
    method: 'POST',
    path: `/crm/v4/associations/deals/${target}/batch/read`,
    body: { inputs: dealIds.map((id) => ({ id })) },
  })
  const results = isRecord(response.body) ? response.body.results : undefined
  if (!Array.isArray(results))
    throw invalidResponse(operation, response, 'a batch association read')
  for (const result of results) {
    const from = isRecord(result) && isRecord(result.from) ? result.from.id : undefined
    const dealId = typeof from === 'number' ? String(from) : from
    if (!isRecordId(dealId) || !byDeal.has(dealId)) continue
    const ids = nextAfter(result) === undefined ? v4Ids(result, 'to') : undefined
    byDeal.set(dealId, ids ?? (await listAssociations(operation, dealId, target)))
  }
  for (const [dealId, ids] of byDeal) byDeal.set(dealId, [...new Set(ids)])
  return byDeal
}

/**
 * Reads a deal with its properties and complete associations.
 * @param operation - The provider operation, for errors and telemetry.
 * @param id - The deal id.
 * @param properties - The properties to read.
 * @returns The deal, or `null` when HubSpot answers 404.
 */
const readDeal = async (
  operation: string,
  id: string,
  properties: readonly string[],
): Promise<CrmDeal | null> => {
  const response = await hubspotRequest({
    operation,
    method: 'GET',
    path: `${DEALS_PATH}/${id}`,
    query: { properties: properties.join(','), associations: 'contacts,companies' },
    accept: [404],
  })
  if (response.status === 404) return null
  const record = toHubSpotRecord(response.body)
  if (!record) throw invalidResponse(operation, response, 'a deal')
  return toCrmDeal(record, await embeddedAssociations(operation, record))
}

/**
 * Builds (and reports) the error for a write to a deal that does not exist.
 * @param operation - The provider operation.
 * @param id - The deal id.
 * @returns The error to throw.
 */
const dealNotFound = (operation: string, id: string): HubSpotApiError =>
  failure(
    'HubSpotHttp404',
    new HubSpotApiError(`HubSpot has no deal with id ${id}`, {
      operation,
      status: 404,
      category: 'OBJECT_NOT_FOUND',
    }),
  )

/**
 * Creates a deal, associated with `contactIds` / `companyIds` in the same
 * call (default association types), then reads it back.
 * @param input - The deal fields; `name` and `stage` are required.
 * @param extraProperties - Custom properties to read back besides the ones written.
 * @returns The deal as stored, with its associations.
 * @throws {TypeError} When `name` / `stage` is missing, an id is not a record id, or a value cannot be sent.
 * @throws {HubSpotApiError} When HubSpot rejected the write or could not be reached.
 */
export const createDeal = async (
  input: CrmDealInput,
  extraProperties: readonly string[] = [],
): Promise<CrmDeal> => {
  if (!isRecord(input)) throw new TypeError('createDeal needs an input object')
  requiredText(input.name, 'createDeal input.name')
  requiredText(input.stage, "createDeal input.stage (the pipeline stage's internal id)")
  const contactIds = input.contactIds === undefined ? [] : idList(input.contactIds, 'contactIds')
  const companyIds = input.companyIds === undefined ? [] : idList(input.companyIds, 'companyIds')
  const properties = dealProperties(input)
  const associations = [
    ...contactIds.map((id) => ({ target: 'contacts' as const, id })),
    ...companyIds.map((id) => ({ target: 'companies' as const, id })),
  ].map(({ target, id }) => ({
    to: { id },
    types: [
      {
        associationCategory: 'HUBSPOT_DEFINED',
        associationTypeId: DEAL_ASSOCIATION_TYPE_IDS[target],
      },
    ],
  }))

  const response = await hubspotRequest({
    operation: 'createDeal',
    method: 'POST',
    path: DEALS_PATH,
    body: { properties, ...(associations.length > 0 ? { associations } : {}) },
  })
  const created = toHubSpotRecord(response.body)
  if (!created) throw invalidResponse('createDeal', response, 'a deal')

  const readBack = withExtraProperties(
    DEAL_READ_PROPERTIES,
    extraProperties,
    Object.keys(input.properties ?? {}),
  )
  const stored = await readDeal('createDeal', created.id, readBack)
  if (!stored) throw dealNotFound('createDeal', created.id)
  return stored
}

/**
 * Adds and removes default associations until a deal is associated with
 * exactly `wanted`.
 * @param dealId - The deal id.
 * @param target - The associated object type.
 * @param wanted - The complete new set of associated ids.
 * @param current - The currently associated ids.
 * @throws {HubSpotApiError} When HubSpot rejected a change or could not be reached.
 */
const syncAssociations = async (
  dealId: string,
  target: DealAssociationTarget,
  wanted: string[],
  current: string[],
): Promise<void> => {
  for (const toId of wanted.filter((id) => !current.includes(id))) {
    await hubspotRequest({
      operation: 'updateDeal',
      method: 'PUT',
      path: `/crm/v4/objects/deals/${dealId}/associations/default/${target}/${toId}`,
    })
  }
  for (const toId of current.filter((id) => !wanted.includes(id))) {
    await hubspotRequest({
      operation: 'updateDeal',
      method: 'DELETE',
      path: `/crm/v4/objects/deals/${dealId}/associations/${target}/${toId}`,
      accept: [404],
    })
  }
}

/**
 * Updates a deal's fields and, when `contactIds` / `companyIds` are present,
 * replaces its associations with exactly those ids; then reads it back.
 * @param id - The deal id.
 * @param patch - The fields to change; absent fields keep their value.
 * @param extraProperties - Custom properties to read back besides the ones written.
 * @returns The deal after the update.
 * @throws {TypeError} When `id` or an associated id is not a record id, `name` / `stage` is blank, or a value cannot be sent.
 * @throws {HubSpotApiError} When no deal has that id (status 404), or HubSpot rejected the write or could not be reached.
 */
export const updateDeal = async (
  id: string,
  patch: Partial<CrmDealInput>,
  extraProperties: readonly string[] = [],
): Promise<CrmDeal> => {
  assertRecordId(id, 'updateDeal id')
  if (!isRecord(patch)) throw new TypeError('updateDeal needs a patch object')
  if (patch.name !== undefined) requiredText(patch.name, 'updateDeal patch.name')
  if (patch.stage !== undefined) requiredText(patch.stage, 'updateDeal patch.stage')
  const contactIds =
    patch.contactIds === undefined ? undefined : idList(patch.contactIds, 'contactIds')
  const companyIds =
    patch.companyIds === undefined ? undefined : idList(patch.companyIds, 'companyIds')
  const properties = dealProperties(patch)
  const writesProperties = Object.keys(properties).length > 0
  const writesAssociations = contactIds !== undefined || companyIds !== undefined
  const readBack = withExtraProperties(
    DEAL_READ_PROPERTIES,
    extraProperties,
    Object.keys(patch.properties ?? {}),
  )

  // The current associations are needed to compute the replacement; an empty
  // patch still has to prove the deal exists.
  let before: CrmDeal | null = null
  if (writesAssociations || !writesProperties) {
    before = await readDeal('updateDeal', id, readBack)
    if (!before) throw dealNotFound('updateDeal', id)
  }

  if (writesProperties) {
    const response: HubSpotResponse = await hubspotRequest({
      operation: 'updateDeal',
      method: 'PATCH',
      path: `${DEALS_PATH}/${id}`,
      body: { properties },
      accept: [404],
    })
    if (response.status === 404) throw dealNotFound('updateDeal', id)
  }

  if (contactIds !== undefined) {
    await syncAssociations(id, 'contacts', contactIds, before?.contactIds ?? [])
  }
  if (companyIds !== undefined) {
    await syncAssociations(id, 'companies', companyIds, before?.companyIds ?? [])
  }

  if (before && !writesProperties && !writesAssociations) return before
  const stored = await readDeal('updateDeal', id, readBack)
  if (!stored) throw dealNotFound('updateDeal', id)
  return stored
}

/**
 * Reads a deal by its HubSpot id, with its complete associations.
 * @param id - The deal id.
 * @param extraProperties - Custom properties to read into `properties`.
 * @returns The deal, or `null` when no deal has that id (or `id` is not a record id).
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const getDeal = async (
  id: string,
  extraProperties: readonly string[] = [],
): Promise<CrmDeal | null> => {
  if (!isRecordId(id)) return null
  return readDeal('getDeal', id, withExtraProperties(DEAL_READ_PROPERTIES, extraProperties))
}

/**
 * Maps a list or search page's results to records.
 * @param response - The 2xx page response.
 * @returns The records.
 * @throws {HubSpotApiError} When the body is not a deal list.
 */
const pageRecords = (response: HubSpotResponse): HubSpotRecord[] => {
  const results = isRecord(response.body) ? response.body.results : undefined
  if (!Array.isArray(results)) throw invalidResponse('listDeals', response, 'a deal list')
  return results.map((result) => {
    const record = toHubSpotRecord(result)
    if (!record) throw invalidResponse('listDeals', response, 'a deal list')
    return record
  })
}

/**
 * Lists deals one page at a time. Without `stage` it reads the object list
 * (associations included); with `stage` it uses the search endpoint (which
 * cannot return associations, so they are batch-read) — search indexes new
 * and changed deals a few seconds late and stops after 10,000 results.
 * @param params - Page size (clamped to 1–100, default 100), cursor and stage.
 * @param extraProperties - Custom properties to read into `properties`.
 * @returns The page and the cursor of the next one.
 * @throws {TypeError} When `cursor` or `stage` is present but not a non-empty string.
 * @throws {HubSpotApiError} When HubSpot could not be reached or answered with an error.
 */
export const listDeals = async (
  params: CrmListDealsParams = {},
  extraProperties: readonly string[] = [],
): Promise<CrmListResult<CrmDeal>> => {
  const limit = pageSize(params.limit)
  const after = pageCursor(params.cursor)
  const properties = withExtraProperties(DEAL_READ_PROPERTIES, extraProperties)
  let items: CrmDeal[]
  let response: HubSpotResponse

  if (params.stage === undefined) {
    response = await hubspotRequest({
      operation: 'listDeals',
      method: 'GET',
      path: DEALS_PATH,
      query: {
        limit: String(limit),
        after,
        properties: properties.join(','),
        associations: 'contacts,companies',
      },
    })
    items = await Promise.all(
      pageRecords(response).map(async (record) =>
        toCrmDeal(record, await embeddedAssociations('listDeals', record)),
      ),
    )
  } else {
    const stage = requiredText(params.stage, "listDeals stage (the pipeline stage's internal id)")
    response = await hubspotRequest({
      operation: 'listDeals',
      method: 'POST',
      path: `${DEALS_PATH}/search`,
      body: {
        filterGroups: [
          { filters: [{ propertyName: DEAL_PROPERTY_NAMES.stage, operator: 'EQ', value: stage }] },
        ],
        properties,
        sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }],
        limit,
        ...(after === undefined ? {} : { after }),
      },
    })
    const records = pageRecords(response)
    const ids = records.map((record) => record.id)
    const [contacts, companies] =
      ids.length === 0
        ? [new Map<string, string[]>(), new Map<string, string[]>()]
        : await Promise.all([
            batchAssociations('listDeals', ids, 'contacts'),
            batchAssociations('listDeals', ids, 'companies'),
          ])
    items = records.map((record) =>
      toCrmDeal(record, {
        contactIds: contacts.get(record.id) ?? [],
        companyIds: companies.get(record.id) ?? [],
      }),
    )
  }

  const nextCursor = nextAfter(response.body)
  return nextCursor === undefined ? { items } : { items, nextCursor }
}
