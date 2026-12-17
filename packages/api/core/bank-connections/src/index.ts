/**
 * Bank-connections (open banking) core interface for molecule.dev.
 *
 * Defines the standard interface for providers that let a user connect a
 * bank account to your app and read its accounts, balances and transactions
 * (Plaid, …). Bond a concrete provider such as
 * `@molecule/api-bank-connections-plaid` with `setProvider()`, then call the
 * convenience functions from your own API routes.
 *
 * The flow has four steps:
 * 1. **Link token** — your API calls `createLinkToken()` for the signed-in
 *    user and returns `linkToken` to the browser.
 * 2. **Widget** — the browser opens the provider's widget (Plaid Link) with
 *    it; on success the widget hands the browser a one-time `publicToken`.
 * 3. **Exchange** — the browser posts `publicToken` to your API, which calls
 *    `exchangePublicToken()` and STORES `accessToken` + `itemId` for that
 *    user (server-side only).
 * 4. **Read** — `getAccounts()` and `syncTransactions()` with the stored
 *    access token; `removeConnection()` when the user disconnects.
 *
 * @example
 * ```typescript
 * import {
 *   createLinkToken,
 *   exchangePublicToken,
 *   getAccounts,
 *   setProvider,
 *   syncTransactions,
 * } from '@molecule/api-bank-connections'
 * import { provider } from '@molecule/api-bank-connections-plaid'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // 1. POST /bank/link-token — the user id comes from the SESSION.
 * const { linkToken } = await createLinkToken({ userId: 'user-123', clientName: 'Budgetly' })
 *
 * // 3. POST /bank/exchange — store the access token server-side, never return it.
 * const { accessToken, itemId } = await exchangePublicToken('public-sandbox-from-the-widget')
 * // await db.bankConnections.insert({ userId: 'user-123', itemId, accessToken, cursor: '' })
 *
 * // 4. Read accounts, then pull every page of transaction changes.
 * const accounts = await getAccounts(accessToken)
 * let cursor = '' // the cursor stored with this connection ('' only for the first sync)
 * let hasMore = true
 * while (hasMore) {
 *   const page = await syncTransactions(accessToken, { cursor })
 *   // Apply page.added (insert), page.modified (update by id), page.removed (delete by id).
 *   cursor = page.nextCursor
 *   hasMore = page.hasMore
 * }
 * // await db.bankConnections.update({ itemId }, { cursor }) — persist it for the next sync.
 * console.log(itemId, accounts.length)
 * ```
 * @remarks
 * - **Server-side only, and the access token is a secret.** `accessToken`
 *   reads the user's bank data with no further check: store it in your
 *   database (encrypted at rest), look it up by the signed-in user, and never
 *   send it to the browser or write it to logs. The browser only ever sees
 *   `linkToken` and `publicToken`. `itemId` is safe to store and log.
 * - **Look connections up by the session's user**, never by an id from the
 *   request: a route that takes an `itemId` or `accessToken` from the client
 *   lets one user read another's bank data.
 * - **`syncTransactions()` returns ONE page.** Loop while `hasMore` is
 *   `true`, applying each page (insert `added`, update `modified` by `id`,
 *   delete `removed` ids), then store `nextCursor` with the connection. The
 *   next sync starts from the stored cursor; starting from `''` again re-reads
 *   the whole history. Use `BankTransaction.id` as a unique key so a
 *   re-applied page cannot duplicate rows.
 * - **`amount` is positive for money OUT** (a purchase, a withdrawal) and
 *   negative for money IN (a deposit, a refund), whichever provider is
 *   bonded. Flip the sign to show income as positive.
 * - **Right after linking, the first sync may be empty** while the provider
 *   pulls the history; sync again when the provider's webhook says new data
 *   is ready (Plaid: `SYNC_UPDATES_AVAILABLE`).
 * - **Provider failures throw.** No provider bonded, a missing secret, or a
 *   provider error (an expired login, a revoked connection) rejects; see the
 *   bonded provider's docs for its error class and codes. A missing secret
 *   throws a tagged config error (clean 503).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
