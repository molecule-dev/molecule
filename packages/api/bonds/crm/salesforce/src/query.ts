/**
 * SOQL query execution (`/query`), including Salesforce's `nextRecordsUrl`
 * batches of nested (subquery) results.
 *
 * SOQL reads the database directly, so a record is visible the moment the
 * write that created it returns — unlike SOSL search, which indexes late.
 *
 * @module
 */

import { salesforceRequest, type SalesforceResponse } from './client.js'
import { invalidResponse, isRecord } from './errors.js'

/** A record as SOQL returns it. */
export type SoqlRecord = Record<string, unknown>

/** One batch of a SOQL result. */
export interface SoqlBatch {
  /** The records of this batch. */
  records: SoqlRecord[]
  /** Salesforce's URL of the next batch; absent on the last one. */
  nextRecordsUrl?: string
}

/** The query-locator path Salesforce returns as `nextRecordsUrl`. */
const NEXT_RECORDS_URL = /^\/services\/data\/v\d+\.\d+\/query\/([A-Za-z0-9]+-\d+)$/

/**
 * Reads one batch out of a query result object.
 * @param operation - The provider operation, for errors.
 * @param response - The response the batch came in (for errors).
 * @param result - The query result object (`{ records, done, nextRecordsUrl }`).
 * @returns The batch.
 * @throws {SalesforceApiError} When the object is not a query result.
 */
const batchOf = (operation: string, response: SalesforceResponse, result: unknown): SoqlBatch => {
  if (!isRecord(result) || !Array.isArray(result.records)) {
    throw invalidResponse(operation, response, 'a SOQL query result')
  }
  const records = result.records.filter(isRecord)
  if (records.length !== result.records.length) {
    throw invalidResponse(operation, response, 'a SOQL query result')
  }
  const next = result.nextRecordsUrl
  if (result.done === false) {
    if (typeof next !== 'string' || !NEXT_RECORDS_URL.test(next)) {
      throw invalidResponse(operation, response, 'a SOQL query result with a valid nextRecordsUrl')
    }
    return { records, nextRecordsUrl: next }
  }
  return { records }
}

/**
 * Runs a SOQL statement and returns its first batch.
 * @param operation - The provider operation, for errors and telemetry.
 * @param soql - The statement; every value in it must come from `soql.ts`.
 * @returns The first batch.
 * @throws {SalesforceApiError} When Salesforce rejects the query or answers unreadably.
 */
export const soqlQuery = async (operation: string, soql: string): Promise<SoqlBatch> => {
  const response = await salesforceRequest({
    operation,
    method: 'GET',
    path: '/query',
    query: { q: soql },
  })
  return batchOf(operation, response, response.body)
}

/**
 * Fetches the batch a `nextRecordsUrl` points at. Only the query locator is
 * taken from it; the request goes to the configured URL like every other call.
 * @param operation - The provider operation, for errors and telemetry.
 * @param nextRecordsUrl - The URL from the previous batch.
 * @returns The next batch.
 * @throws {SalesforceApiError} When Salesforce rejects the request or answers unreadably.
 */
const nextBatch = async (operation: string, nextRecordsUrl: string): Promise<SoqlBatch> => {
  const locator = NEXT_RECORDS_URL.exec(nextRecordsUrl)?.[1] as string
  const response = await salesforceRequest({
    operation,
    method: 'GET',
    path: `/query/${locator}`,
  })
  return batchOf(operation, response, response.body)
}

/**
 * Collects every record of a result, following `nextRecordsUrl` batches.
 * @param operation - The provider operation, for errors and telemetry.
 * @param first - The first batch.
 * @returns All records.
 */
const drain = async (operation: string, first: SoqlBatch): Promise<SoqlRecord[]> => {
  const records = [...first.records]
  let next = first.nextRecordsUrl
  while (next !== undefined) {
    const batch = await nextBatch(operation, next)
    records.push(...batch.records)
    next = batch.nextRecordsUrl
  }
  return records
}

/**
 * Collects every record of a nested subquery result (e.g. a deal's
 * `OpportunityContactRoles`), following its batches. Salesforce reports an
 * empty subquery as `null`.
 * @param operation - The provider operation, for errors and telemetry.
 * @param nested - The subquery field's value.
 * @returns All records of the subquery.
 * @throws {SalesforceApiError} When the value is not a query result.
 */
export const nestedRecords = async (operation: string, nested: unknown): Promise<SoqlRecord[]> => {
  if (nested === null || nested === undefined) return []
  const batch = batchOf(operation, { status: 200, body: nested }, nested)
  return drain(operation, batch)
}
