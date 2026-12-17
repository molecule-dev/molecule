/**
 * Completes a record's nested list (a product's variants, an order's line
 * items) past its first page.
 *
 * @module
 */

import { shopifyGraphql } from './client.js'
import { invalidResponse } from './errors.js'
import { readPage, requireRecord } from './mapping.js'

/**
 * Follow-up pages one record may need before the answer is treated as
 * broken: far above Shopify's own per-record limits (2,048 variants per
 * product), so it only trips on a cursor that never ends.
 */
export const MAX_FOLLOW_UP_PAGES = 50

/** What to page through. */
export interface FollowUp<T> {
  /** The provider operation, for errors and telemetry. */
  operation: string
  /** The follow-up query document (variables `$id`, `$first`, `$after`). */
  query: string
  /** The root field holding the record (`'product'`, `'order'`). */
  root: 'product' | 'order'
  /** The record's connection field (`'variants'`, `'lineItems'`). */
  field: 'variants' | 'lineItems'
  /** The record's global id. */
  id: string
  /** The page size. */
  first: number
  /** The cursor after the first page. */
  after: string
  /** Maps one node; `where` is its path for errors. */
  map: (node: unknown, where: string) => T
}

/**
 * Reads every remaining page of a record's nested list.
 * @param followUp - The record, its query and the node mapper.
 * @returns The remaining items in order, or `null` when the record no longer
 *   exists (deleted between the first query and this one).
 * @throws {ShopifyApiError} When a page fails or the cursor never ends.
 */
export const readRemaining = async <T>(followUp: FollowUp<T>): Promise<T[] | null> => {
  const { operation, root, field } = followUp
  const items: T[] = []
  const seen = new Set<string>()
  let after: string | undefined = followUp.after
  for (let page = 0; after !== undefined; page += 1) {
    if (page >= MAX_FOLLOW_UP_PAGES || seen.has(after)) {
      throw invalidResponse(operation, `${root}.${field} paging did not end`)
    }
    seen.add(after)
    const data = await shopifyGraphql({
      operation,
      query: followUp.query,
      variables: { id: followUp.id, first: followUp.first, after },
    })
    if (data[root] === null) return null
    const record = requireRecord(operation, data[root], root)
    const connection = readPage(operation, record[field], `${root}.${field}`)
    connection.nodes.forEach((node, index) => {
      items.push(followUp.map(node, `${root}.${field}.nodes[${index}]`))
    })
    after = connection.nextCursor
  }
  return items
}
