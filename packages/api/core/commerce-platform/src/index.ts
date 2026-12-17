/**
 * Commerce platform core interface for molecule.dev.
 *
 * Defines the standard, READ-ONLY interface for hosted commerce platforms
 * (Shopify, …): the store's products with their variants, its orders with
 * their line items, and its customers. Use it to show a store's catalog in
 * your app, sync orders into your own database, or look up who bought what.
 * Bond a concrete provider such as `@molecule/api-commerce-platform-shopify`
 * with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   getCustomer,
 *   getOrder,
 *   getProduct,
 *   listOrders,
 *   listProducts,
 *   setProvider,
 * } from '@molecule/api-commerce-platform'
 * import { provider, quoteSearchValue } from '@molecule/api-commerce-platform-shopify'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Page through the active catalog. Follow nextCursor until it is absent.
 * let cursor: string | undefined
 * do {
 *   const page = await listProducts({ query: 'status:active', cursor })
 *   for (const product of page.products) {
 *     for (const variant of product.variants) {
 *       console.log(product.title, variant.title, variant.price.amount, variant.price.currencyCode)
 *     }
 *   }
 *   cursor = page.nextCursor
 * } while (cursor)
 *
 * // A search box: QUOTE the user's text so it cannot add filters of its own.
 * const userText = 'blue tee'
 * const results = await listProducts({
 *   query: `status:active title:${quoteSearchValue(userText)}`,
 *   limit: 10,
 * })
 *
 * // The newest orders first.
 * const { orders } = await listOrders({ limit: 10 })
 * for (const order of orders) console.log(order.name, order.totalPrice.amount)
 *
 * // A missing record is null, not an error.
 * const product = await getProduct('gid://shopify/Product/1234567890')
 * if (!product) {
 *   // res.status(404) …
 * }
 * const order = await getOrder('gid://shopify/Order/1234567890')
 * const customer = await getCustomer('gid://shopify/Customer/1234567890')
 * ```
 * @remarks
 * - **SERVER-ONLY and read-only.** The provider authenticates with a secret
 *   platform token; call it from your API, never from client code. Never let
 *   a client read an order or customer by id without checking it belongs to
 *   them — ids are guessable.
 * - **Not found is `null`, failure throws.** The getters resolve `null` for
 *   a missing record and for an id that cannot name one (so a bad URL
 *   parameter becomes your 404, not a 500). Everything throws when the
 *   platform gave no answer (not configured, unreachable, rate limited,
 *   rejected).
 * - **Ids are the platform's strings.** Store the `id` a list or getter
 *   returned; never build one or pass a handle, an order name such as
 *   `'#1001'` or an email where an id is expected.
 * - **Money is a decimal string**, never cents or a float: `{ amount: '19.99',
 *   currencyCode: 'USD' }`, in the shop's currency. Use a decimal library to
 *   add amounts. A line item's `price` is the UNIT price before discounts.
 * - **Lists are complete per record**: a product carries every variant and
 *   an order every line item, even past one API page. Orders list newest
 *   first.
 * - **Paging:** pass `nextCursor` back as `cursor` until it is absent. It is
 *   opaque — never build one, and never treat a short page as the end.
 * - **`query` is the platform's own search syntax**, not free text. Quote
 *   any user input with the bond's helper (Shopify: `quoteSearchValue()`),
 *   or a search box value such as `OR status:draft` widens the filter.
 * - **Statuses are lower-case words**: product `status` is `'active'`,
 *   `'draft'` or `'archived'` (only fully published products are
 *   `'active'`); order `financialStatus` / `fulfillmentStatus` are
 *   snake_case words such as `'paid'` and `'unfulfilled'`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
