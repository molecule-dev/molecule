/**
 * Shopify commerce platform provider for molecule.dev.
 *
 * @see https://shopify.dev/docs/api/admin-graphql
 *
 * @example
 * ```typescript
 * import { getOrder, listProducts, setProvider } from '@molecule/api-commerce-platform'
 * import {
 *   provider,
 *   quoteSearchValue,
 *   verifyWebhookSignature,
 * } from '@molecule/api-commerce-platform-shopify'
 *
 * // Bond Shopify once at startup. The environment is read on each call:
 * // SHOPIFY_STORE_DOMAIN=my-store.myshopify.com plus EITHER
 * // SHOPIFY_ACCESS_TOKEN=shpat_… (an app created before December 1, 2026)
 * // OR SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET (a Dev Dashboard app).
 * setProvider(provider)
 *
 * // A storefront search: quote the user's text so it stays one phrase.
 * const searchText = 'blue tee'
 * const page = await listProducts({
 *   query: `status:active title:${quoteSearchValue(searchText)}`,
 * })
 * for (const product of page.products) {
 *   console.log(product.title, product.variants[0]?.price.amount)
 * }
 *
 * // Webhook route: verify the RAW body before trusting the payload.
 * // app.post('/webhooks/shopify', express.raw({ type: 'application/json' }), async (req, res) => {
 * const rawBody = '{"id":820982911946154500,"admin_graphql_api_id":"gid://shopify/Order/820982911946154500"}'
 * const hmacHeader = 'value of req.headers["x-shopify-hmac-sha256"]'
 * if (!verifyWebhookSignature(rawBody, hmacHeader)) {
 *   // res.status(401).end(); return
 * }
 * // Skip a delivery whose req.headers['x-shopify-webhook-id'] you already processed.
 * const payload = JSON.parse(rawBody) as { admin_graphql_api_id: string }
 * const order = await getOrder(payload.admin_graphql_api_id)
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Shopify Admin GraphQL API with the
 *   runtime's global `fetch`** (`https://<SHOPIFY_STORE_DOMAIN>/admin/api/<SHOPIFY_API_VERSION>/graphql.json`,
 *   15 s timeout, `redirect: 'error'` so the token is never replayed to
 *   another host), and verifies webhooks with `node:crypto`.
 * - **Every caller value travels as a GraphQL variable.** The query
 *   documents are constants; ids, cursors, page sizes and search queries are
 *   never spliced into GraphQL text.
 * - **Configuration is lazy and validated on each call.**
 *   `SHOPIFY_STORE_DOMAIN` must be the store's myshopify.com hostname only
 *   (`my-store.myshopify.com`): a scheme, path, port, slash, `..` or a custom
 *   domain is refused with a tagged config error (503,
 *   `config.notConfigured`) that names the key but never echoes its value.
 *   `SHOPIFY_API_VERSION` (default `2025-04`) must be `YYYY-MM` or
 *   `unstable`; Shopify serves a retired version with its oldest supported
 *   one, and this bond only reads fields that exist from `2025-04` on and
 *   are not deprecated. `SHOPIFY_BASE_URL` replaces the
 *   `https://<SHOPIFY_STORE_DOMAIN>` origin (https only, http just for
 *   localhost).
 * - **Two ways to authenticate.** `SHOPIFY_ACCESS_TOKEN` (an Admin API
 *   token, `shpat_…`, of a custom app created in the Shopify admin before
 *   December 1, 2026) wins when set. Apps created since then show no token:
 *   set `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` and the bond exchanges
 *   them for a 24-hour token (client credentials grant — the app and store
 *   must be in the same Shopify organization), caches it in memory,
 *   refreshes it five minutes before expiry, and replaces it once if Shopify
 *   rejects it with 401. Neither configured throws a tagged config-missing
 *   error naming `SHOPIFY_ACCESS_TOKEN`.
 * - **Access:** grant `read_products`, `read_orders` and `read_customers`.
 *   Orders older than 60 days need `read_all_orders`. Customer fields are
 *   protected customer data: an app without that access (Dev Dashboard →
 *   Settings → Access requests) fails with code `ACCESS_DENIED`.
 * - **Ids are Shopify global ids** (`gid://shopify/Product/123`). The
 *   getters also accept the bare numeric id webhook payloads carry, and
 *   resolve `null` without a request for anything that cannot name a record
 *   of that type (another type's gid, a handle, `'#1001'`). From a webhook
 *   payload, pass `admin_graphql_api_id`: `JSON.parse` rounds a numeric `id`
 *   above 2^53.
 * - **Complete records:** a list page holds up to 20 products or orders
 *   (`limit` is clamped to 1–20, default 20), each with every variant / line
 *   item — records past the first nested page are completed with follow-up
 *   queries. `images` are the image URLs among a product's first 10 media
 *   items. Orders list newest first (by processed time).
 * - **Mapping:** money is the shop-currency `{ amount, currencyCode }` with
 *   the decimal string Shopify returns; line item `price` is
 *   `originalUnitPriceSet` (unit price before discounts); order `totalPrice`
 *   is `totalPriceSet`. Product `status` is `'active'` only for `ACTIVE` and
 *   `'archived'` for `ARCHIVED`; `DRAFT`, `UNLISTED` and future statuses
 *   read as `'draft'`. Order statuses are Shopify's display statuses in
 *   lower case (`'paid'`, `'partially_refunded'`, `'unfulfilled'`).
 * - **Search syntax:** `query` is Shopify's search syntax. Put user input in
 *   it only through `quoteSearchValue()`, or `OR status:draft` typed into a
 *   search box widens your filter.
 * - **Failures throw `ShopifyApiError`** — a non-2xx response, a GraphQL
 *   `errors` entry (even beside partial data), `userErrors`, a network
 *   failure, a timeout or an unreadable body — carrying `status`, `code`
 *   (e.g. `ACCESS_DENIED`, `THROTTLED`), `requestId`, `errors`,
 *   `userErrors` and `operation`, after reporting the class through
 *   `trackBondFailure`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500. A rate limit
 *   is retried twice, after the wait Shopify's throttle status implies
 *   (1–10 s), then thrown with code `THROTTLED`.
 * - **`verifyWebhookSignature(rawBody, hmacHeader, secret?)`** checks
 *   `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 of the raw body) with
 *   `timingSafeEqual`, keyed by `secret`, `SHOPIFY_WEBHOOK_SECRET` or
 *   `SHOPIFY_CLIENT_SECRET`. It returns `false` for any bad delivery and
 *   throws only for server mistakes (no secret, a parsed body). Shopify signs
 *   no timestamp: skip repeated `X-Shopify-Webhook-Id` values.
 *
 * @module
 */

export { resetShopifyTokenCache, SHOPIFY_TOKEN_REFRESH_MARGIN_MS } from './auth.js'
export * from './browser-guard.js'
export type { ShopifyGraphqlRequest } from './client.js'
export { SHOPIFY_MAX_THROTTLE_WAIT_MS, SHOPIFY_THROTTLE_RETRIES, shopifyGraphql } from './client.js'
export { SHOPIFY_DEFAULT_API_VERSION } from './config.js'
export type { ShopifyGraphqlErrorDetail, ShopifyUserErrorDetail } from './errors.js'
export { ShopifyApiError } from './errors.js'
export { SHOPIFY_TIMEOUT_MS } from './http.js'
export * from './provider.js'
export * from './search.js'
export * from './secrets.js'
export * from './webhook.js'
