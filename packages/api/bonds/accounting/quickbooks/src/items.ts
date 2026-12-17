/**
 * QuickBooks products and services (Items) — how a sales line reaches an
 * income account.
 *
 * A QuickBooks invoice line cannot name an account: it names an Item, and
 * the Item's income account is where the sale posts. A line without an Item
 * is "documentation" and QuickBooks ignores its amount. So for each income
 * account a sales line asks for, the bond picks the active Service (else
 * Non-inventory) item that posts to it, lowest id first. Inventory items are
 * never picked: selling one would also move stock and cost of goods.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/item
 *
 * @module
 */

import { queryAllRows, type QuickBooksCredentials } from './client.js'
import { isRecord, refValueOf, stringOf } from './values.js'

/** How many pages of 1,000 items the bond reads looking for sales items before refusing. */
export const QUICKBOOKS_ITEM_MAX_PAGES = 10

/** The item types a sales line may use, most preferred first. */
const SALES_ITEM_TYPES: readonly string[] = ['Service', 'NonInventory']

/** A sales item that posts to one income account. */
interface SalesItem {
  /** The item's `Id`. */
  id: string
  /** Its place in `SALES_ITEM_TYPES` (lower is preferred). */
  rank: number
}

/**
 * Orders two digit-only ids numerically without converting them to numbers
 * (ids may exceed `Number.MAX_SAFE_INTEGER`).
 * @param a - One id.
 * @param b - The other id.
 * @returns Negative when `a` is lower, positive when higher, `0` when equal.
 */
const compareIds = (a: string, b: string): number =>
  a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0

/**
 * Finds, for each income account id, the item a sales line should use.
 * @param accountIds - The income account ids the lines post to.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The item id for each account id that has one; accounts without
 *   a usable item are missing from the map.
 * @throws {QuickBooksApiError} When QuickBooks could not answer.
 */
export const salesItemsFor = async (
  accountIds: ReadonlySet<string>,
  credentials: QuickBooksCredentials,
): Promise<Map<string, string>> => {
  const rows = await queryAllRows(
    'createInvoice',
    { entity: 'Item', where: ['Active = true'] },
    credentials,
    QUICKBOOKS_ITEM_MAX_PAGES,
  )
  const best = new Map<string, SalesItem>()
  for (const row of rows) {
    if (!isRecord(row) || row.Active === false) continue
    const id = stringOf(row, 'Id')
    const rank = SALES_ITEM_TYPES.indexOf(stringOf(row, 'Type') ?? '')
    const accountId = refValueOf(row, 'IncomeAccountRef')
    if (!id || rank < 0 || !accountId || !accountIds.has(accountId)) continue
    const current = best.get(accountId)
    if (
      !current ||
      rank < current.rank ||
      (rank === current.rank && compareIds(id, current.id) < 0)
    ) {
      best.set(accountId, { id, rank })
    }
  }
  return new Map([...best].map(([accountId, item]) => [accountId, item.id]))
}
