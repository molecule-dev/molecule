/**
 * Type definitions for the commerce platform core interface.
 *
 * @module
 */

/**
 * A money amount in one currency.
 */
export interface CommerceMoney {
  /**
   * The amount as a decimal string in major units, exactly as the platform
   * reports it (e.g. `'19.99'`, `'1200.0'`) — never cents, never a float.
   * Parse it with a decimal library or compare it as a string; summing
   * `Number(amount)` values drifts by fractions of a cent.
   */
  amount: string
  /** ISO 4217 currency code (e.g. `'USD'`, `'EUR'`). */
  currencyCode: string
}

/**
 * One purchasable variant of a product (a size, a color, …). A product
 * without options still has exactly one variant.
 */
export interface CommerceVariant {
  /** The platform's own variant id (Shopify: `'gid://shopify/ProductVariant/123'`). */
  id: string
  /** Variant title (Shopify: `'Default Title'` for a product without options). */
  title: string
  /** Stock keeping unit; absent when the merchant set none. */
  sku?: string
  /** Unit price in the shop's currency. */
  price: CommerceMoney
  /**
   * Units available to sell across locations; absent when the platform does
   * not track inventory for this variant. Can be negative when overselling is
   * allowed.
   */
  inventoryQuantity?: number
}

/**
 * A product's publication status.
 *
 * - `'active'` — published and sellable.
 * - `'draft'` — not published (also every status the platform reports that
 *   is neither active nor archived, so only fully published products read
 *   as `'active'`).
 * - `'archived'` — retired by the merchant.
 */
export type CommerceProductStatus = 'active' | 'draft' | 'archived'

/**
 * A product in the store's catalog.
 */
export interface CommerceProduct {
  /** The platform's own product id (Shopify: `'gid://shopify/Product/123'`). */
  id: string
  /** URL slug, unique per store (e.g. `'classic-tee'`). */
  handle: string
  /** Product title. */
  title: string
  /** Description as PLAIN TEXT (markup stripped); absent when empty. */
  description?: string
  /**
   * Publication status. Show `'active'` products only on a public
   * storefront — drafts and archived products are not for sale.
   */
  status: CommerceProductStatus
  /** Every variant of the product, complete (never just the first page). */
  variants: CommerceVariant[]
  /** Image URLs in the merchant's display order. */
  images?: string[]
  /** Merchant tags. */
  tags?: string[]
  /** When the product was last modified (ISO 8601). */
  updatedAt?: string
}

/**
 * One line of an order.
 */
export interface CommerceOrderLineItem {
  /** The platform's own line item id (Shopify: `'gid://shopify/LineItem/123'`). */
  id: string
  /** The product title as it was when the order was placed. */
  title: string
  /** Units ordered. */
  quantity: number
  /** Stock keeping unit, when the variant had one. */
  sku?: string
  /**
   * UNIT price when the order was placed, before discounts, in the shop's
   * currency. Multiply by `quantity` for the line subtotal.
   */
  price: CommerceMoney
}

/**
 * An order placed in the store.
 */
export interface CommerceOrder {
  /** The platform's own order id (Shopify: `'gid://shopify/Order/123'`). */
  id: string
  /** The order's display name shown to customers (Shopify: `'#1001'`). */
  name: string
  /** The email the customer gave at checkout; absent when none was given. */
  email?: string
  /**
   * Payment state as a lower-case snake_case word (e.g. `'paid'`,
   * `'pending'`, `'partially_refunded'`, `'refunded'`); absent when the
   * platform reports none.
   */
  financialStatus?: string
  /**
   * Fulfillment state as a lower-case snake_case word (e.g. `'unfulfilled'`,
   * `'partially_fulfilled'`, `'fulfilled'`).
   */
  fulfillmentStatus?: string
  /**
   * The order total when it was placed, including taxes, shipping and
   * discounts, in the shop's currency. Later refunds are not subtracted.
   */
  totalPrice: CommerceMoney
  /** Every line of the order, complete (never just the first page). */
  lineItems: CommerceOrderLineItem[]
  /** When the order was created (ISO 8601). */
  createdAt?: string
}

/**
 * A customer of the store.
 */
export interface CommerceCustomer {
  /** The platform's own customer id (Shopify: `'gid://shopify/Customer/123'`). */
  id: string
  /** The customer's default email address. */
  email?: string
  /** First name. */
  firstName?: string
  /** Last name. */
  lastName?: string
  /** The customer's default phone number, as stored (usually E.164, e.g. `'+14155550100'`). */
  phone?: string
  /** Merchant tags. */
  tags?: string[]
}

/**
 * Paging and filter options for a list call.
 */
export interface CommerceListOptions {
  /**
   * Page size. Providers clamp it to their own range (Shopify: 1–20,
   * default 20). Read `nextCursor`, not the page length, to know whether
   * more results exist.
   */
  limit?: number
  /** The `nextCursor` of the previous page, unchanged; omit for the first page. */
  cursor?: string
  /**
   * A filter in the PLATFORM'S OWN search syntax (Shopify:
   * `'status:active tag:sale'`). Never splice user input into it unquoted —
   * a search box value of `OR status:draft` would widen the filter. Quote
   * user text with the bond's helper (Shopify: `quoteSearchValue()`).
   */
  query?: string
}

/**
 * One page of products.
 */
export interface CommerceProductPage {
  /** The products on this page. */
  products: CommerceProduct[]
  /**
   * Opaque cursor for the next page — pass it back unchanged as `cursor`.
   * Absent on the last page; never build or parse one yourself.
   */
  nextCursor?: string
}

/**
 * One page of orders.
 */
export interface CommerceOrderPage {
  /** The orders on this page, newest first. */
  orders: CommerceOrder[]
  /**
   * Opaque cursor for the next page — pass it back unchanged as `cursor`.
   * Absent on the last page; never build or parse one yourself.
   */
  nextCursor?: string
}

/**
 * Commerce platform provider interface. Each bond (Shopify, …) implements it
 * against its platform's API.
 *
 * Every method is READ-ONLY. A record that does not exist (including an id
 * that cannot name one) resolves `null` from the getters — never an error.
 * Methods throw only when the platform gave no answer: not configured,
 * unreachable, rate limited, or the request was rejected.
 */
export interface CommercePlatformProvider {
  /** The platform's name (e.g. `'shopify'`). */
  readonly name: string

  /**
   * Lists products one page at a time. Follow `nextCursor` until it is absent.
   */
  listProducts(options?: CommerceListOptions): Promise<CommerceProductPage>

  /**
   * Reads one product, with every variant.
   *
   * @returns The product, or `null` when no product has that id.
   */
  getProduct(id: string): Promise<CommerceProduct | null>

  /**
   * Lists orders one page at a time, newest first. Follow `nextCursor` until
   * it is absent.
   */
  listOrders(options?: CommerceListOptions): Promise<CommerceOrderPage>

  /**
   * Reads one order, with every line item.
   *
   * @returns The order, or `null` when no order has that id.
   */
  getOrder(id: string): Promise<CommerceOrder | null>

  /**
   * Reads one customer.
   *
   * @returns The customer, or `null` when no customer has that id.
   */
  getCustomer(id: string): Promise<CommerceCustomer | null>
}
