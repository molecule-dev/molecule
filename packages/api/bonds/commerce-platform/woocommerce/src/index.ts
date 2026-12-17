/**
 * WooCommerce commerce platform provider for molecule.dev.
 *
 * @see https://woocommerce.github.io/woocommerce-rest-api-docs/
 *
 * @example
 * ```typescript
 * import { getOrder, listProducts, setProvider } from '@molecule/api-commerce-platform'
 * import {
 *   isWebhookPing,
 *   provider,
 *   quoteSearchValue,
 *   verifyWebhookSignature,
 * } from '@molecule/api-commerce-platform-woocommerce'
 *
 * // Bond WooCommerce once at startup. The environment is read on each call:
 * // WOOCOMMERCE_URL=https://shop.example.com
 * // WOOCOMMERCE_CONSUMER_KEY=ck_…  WOOCOMMERCE_CONSUMER_SECRET=cs_…
 * setProvider(provider)
 *
 * // A storefront search: published products only, the user's text as ONE value.
 * const searchText = 'blue tee'
 * const page = await listProducts({
 *   query: `status=publish&search=${quoteSearchValue(searchText)}`,
 * })
 * for (const product of page.products) {
 *   console.log(product.title, product.variants[0]?.price.amount)
 * }
 *
 * // Webhook route: answer the save-time ping, then verify the RAW body.
 * // app.post('/webhooks/woocommerce', express.raw({ type: () => true }), async (req, res) => {
 * const rawBody = '{"id":727,"status":"processing"}'
 * const signatureHeader = 'value of req.headers["x-wc-webhook-signature"]'
 * if (isWebhookPing(rawBody)) {
 *   // res.status(200).end(); return
 * }
 * if (!verifyWebhookSignature(rawBody, signatureHeader)) {
 *   // res.status(401).end(); return
 * }
 * const payload = JSON.parse(rawBody) as { id: number }
 * const order = await getOrder(String(payload.id)) // re-read: deliveries can be replayed
 * ```
 * @remarks
 * - **Zero dependencies — talks to the WooCommerce REST API v3 with the
 *   runtime's global `fetch`** (`<WOOCOMMERCE_URL>/wp-json/wc/v3`, 15 s
 *   timeout, `redirect: 'error'` so the keys are never replayed to another
 *   host), and verifies webhooks with `node:crypto`.
 * - **Configuration is lazy and validated on each call.** `WOOCOMMERCE_URL`
 *   is the WordPress site address (`https://shop.example.com`, a
 *   subdirectory included if WordPress lives in one). It must be `https:`
 *   (plain `http:` only for localhost / 127.x / ::1): the consumer key and
 *   secret travel in an HTTP Basic `Authorization` header on every request.
 *   A value with `/wp-json` or `/wp-admin`, credentials, a query or a
 *   fragment is refused with a tagged config error (503,
 *   `config.notConfigured`) that names the key but never echoes its value.
 *   `WOOCOMMERCE_BASE_URL` replaces the whole `<WOOCOMMERCE_URL>/wp-json/wc/v3`
 *   API root (an egress proxy, a test double, a custom REST prefix) under the
 *   same rules. A missing `WOOCOMMERCE_CONSUMER_KEY` / `_SECRET` throws a
 *   tagged config-missing error naming it.
 * - **Access:** create the key under WooCommerce → Settings → Advanced →
 *   REST API with **Read** permission, for an Administrator or Shop manager
 *   (reading the store currency needs `manage_woocommerce`). A 401 on a
 *   correct key usually means the web server drops the `Authorization`
 *   header before PHP sees it — fix the server, never move the keys into the
 *   URL.
 * - **Ids are WooCommerce's numeric ids as strings** (`'123'`). The getters
 *   also accept a number (from an untyped webhook payload) and resolve `null`
 *   without a request for anything that cannot name a record (a slug, an
 *   order number such as `'#1001'`, `'0'`). `getProduct` of a variation id
 *   is `null`: variations are variants. A 404 only becomes `null` when
 *   WooCommerce says the id is invalid — a missing REST route (wrong
 *   `WOOCOMMERCE_URL`, WooCommerce inactive) throws.
 * - **Paging:** `limit` is clamped to 1–100 (default 20). `nextCursor` comes
 *   from WordPress's `X-WP-TotalPages` header; pass it back unchanged.
 * - **`query` is a URL query string of WooCommerce list filters**, e.g.
 *   `status=publish&category=15&search=<quoteSearchValue(text)>`. Every
 *   filter must be one WooCommerce documents for that list
 *   (`WOOCOMMERCE_PRODUCT_FILTERS`, `WOOCOMMERCE_ORDER_FILTERS`); anything
 *   else — `page`, `per_page`, a typo, Shopify syntax like `status:active` —
 *   throws a `TypeError`, because WordPress silently ignores an unknown
 *   parameter and would return an UNFILTERED list. Put user input in it only
 *   through `quoteSearchValue()` (percent-encoding), or `tee&status=draft`
 *   typed into a search box adds a filter. Products list in every status but
 *   trash unless you filter `status=publish`; orders always list newest
 *   first.
 * - **Products:** `title`, variant titles and tags are decoded from
 *   WordPress's HTML escaping (`Shirts &amp; Tops` → `Shirts & Tops`);
 *   `description` is the description (else the short description) with its
 *   HTML stripped. `status` is `'active'` only for a published product
 *   visible in the catalog, `'archived'` for a trashed one, `'draft'`
 *   otherwise. A variable product's variants are its enabled, priced
 *   variations (all pages, read four products at a time), titled by their
 *   attribute values (`'Large / Blue'`); a simple or external product is one
 *   variant with the product's own id, sku, price and stock; a grouped
 *   product has none (its children are products). A variant's `price` is the
 *   current selling price (the sale price while on sale) in the store
 *   currency, read from `GET /data/currencies/current` and cached for 10
 *   minutes. `inventoryQuantity` is set only when WooCommerce manages stock.
 * - **Orders:** `name` is `'#'` plus the order number; `email` is the billing
 *   email; `totalPrice` is `total` in the order's currency. WooCommerce has
 *   one status for payment and fulfillment: `pending` / `on-hold` read as
 *   `'pending'` + `'unfulfilled'`, `processing` as `'paid'` +
 *   `'unfulfilled'`, `completed` as `'paid'` + `'fulfilled'` (both
 *   `'partially_refunded'` once refunded), `refunded` as `'refunded'`,
 *   `cancelled` as `'voided'`, `failed` as `'failed'`, and a plugin's own
 *   status as `'paid'` or `'pending'` by its payment date, with no
 *   fulfillment state. A line item's `price` is its unit price before
 *   discounts (`subtotal / quantity`, tax included when the store's prices
 *   include tax), computed in exact decimal arithmetic.
 * - **Customers:** email and names fall back to the billing address; `phone`
 *   is the billing phone; WooCommerce has no customer tags.
 * - **Failures throw `WooCommerceApiError`** — a non-2xx response, a network
 *   failure, a refused redirect, a timeout or a body that is not JSON or not
 *   the documented shape — carrying `status`, WordPress's error `code` (e.g.
 *   `woocommerce_rest_cannot_view`) and `operation`, after reporting the
 *   class through `trackBondFailure`. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic
 *   500. A `429` / `503` is retried twice after its `Retry-After` (1 s when
 *   absent; a wait over 10 s is thrown at once).
 * - **`verifyWebhookSignature(rawBody, signatureHeader, secret?)`** checks
 *   `X-WC-Webhook-Signature` (base64 HMAC-SHA256 of the raw body) with
 *   `timingSafeEqual`, keyed by `secret` or `WOOCOMMERCE_WEBHOOK_SECRET`. It
 *   returns `false` for any bad delivery and throws only for server mistakes
 *   (no secret, a parsed body). WooCommerce signs no timestamp: re-read the
 *   record by id before acting. **`isWebhookPing(rawBody)`** recognizes the
 *   unsigned `webhook_id=<id>` request WooCommerce sends when a webhook is
 *   saved; answer it with 200 or WooCommerce reports the webhook as failing.
 *
 * @module
 */

export * from './browser-guard.js'
export type { WooCommerceRequest, WooCommerceResponse } from './client.js'
export {
  WOOCOMMERCE_MAX_RETRY_WAIT_MS,
  WOOCOMMERCE_RETRIES,
  WOOCOMMERCE_TIMEOUT_MS,
  wooGet,
  wooGetOrNull,
} from './client.js'
export { WOOCOMMERCE_API_PATH } from './config.js'
export { resetWooCommerceCurrencyCache, WOOCOMMERCE_CURRENCY_CACHE_MS } from './currency.js'
export { WooCommerceApiError } from './errors.js'
export { WOOCOMMERCE_VARIATION_CONCURRENCY } from './products.js'
export * from './provider.js'
export {
  quoteSearchValue,
  WOOCOMMERCE_DEFAULT_PAGE_SIZE,
  WOOCOMMERCE_ORDER_FILTERS,
  WOOCOMMERCE_PAGE_MAX,
  WOOCOMMERCE_PRODUCT_FILTERS,
} from './search.js'
export * from './secrets.js'
export * from './webhook.js'
