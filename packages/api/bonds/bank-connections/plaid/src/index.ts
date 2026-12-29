/**
 * Plaid bank-connections provider for molecule.dev.
 *
 * @see https://plaid.com/docs/api/
 *
 * @example
 * ```typescript
 * import { createLinkToken, exchangePublicToken, setProvider } from '@molecule/api-bank-connections'
 * import { provider } from '@molecule/api-bank-connections-plaid'
 *
 * setProvider(provider) // reads PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV per call
 *
 * const { linkToken } = await createLinkToken({
 *   userId: 'user-123',
 *   clientName: 'Budgetly',
 *   webhookUrl: 'https://api.example.com/webhooks/plaid',
 * })
 * // After Plaid Link completes, exchange and persist accessToken server-side only:
 * const { accessToken, itemId } = await exchangePublicToken('public-sandbox-from-link')
 * console.log(linkToken, itemId, Boolean(accessToken))
 * ```
 *
 * @example
 * ```typescript
 * // Webhook JWT verification and incremental transaction sync:
 * import {
 *   createLinkToken,
 *   exchangePublicToken,
 *   setProvider,
 *   syncTransactions,
 * } from '@molecule/api-bank-connections'
 * import {
 *   PLAID_VERIFICATION_HEADER,
 *   PlaidWebhookVerificationError,
 *   provider,
 *   verifyWebhookJwt,
 * } from '@molecule/api-bank-connections-plaid'
 *
 * // Bond Plaid once at startup (reads PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV per call).
 * setProvider(provider)
 *
 * // POST /bank/link-token — userId from the session; send linkToken to Plaid Link.
 * const { linkToken } = await createLinkToken({
 *   userId: 'user-123',
 *   clientName: 'Budgetly',
 *   webhookUrl: 'https://api.example.com/webhooks/plaid',
 * })
 *
 * // POST /bank/exchange — Link's onSuccess public token; store, never return, the access token.
 * const { accessToken, itemId } = await exchangePublicToken('public-sandbox-from-link')
 * // await db.bankConnections.insert({ userId: 'user-123', itemId, accessToken, cursor: '' })
 *
 * // POST /webhooks/plaid — verify BEFORE acting; pass the RAW body, never req.body.
 * // Call it as plaidWebhook(req.rawBody, req.headers[PLAID_VERIFICATION_HEADER]).
 * async function plaidWebhook(
 *   rawBody: string,
 *   verificationHeader: string | string[] | undefined,
 * ): Promise<number> {
 *   let event
 *   try {
 *     event = await verifyWebhookJwt(rawBody, verificationHeader)
 *   } catch (error) {
 *     if (error instanceof PlaidWebhookVerificationError) return 401 // forged, stale or tampered
 *     throw error // PlaidApiError (the key fetch failed): let it 500 so Plaid retries
 *   }
 *   if (event.webhook_type === 'TRANSACTIONS' && event.webhook_code === 'SYNC_UPDATES_AVAILABLE') {
 *     // Load the connection by event.item_id, then page from its stored cursor:
 *     // const page = await syncTransactions(connection.accessToken, { cursor: connection.cursor })
 *   }
 *   return 200
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to Plaid's REST API with the runtime's global
 *   `fetch`** (JSON `POST`, 30 s timeout, `Plaid-Version: 2020-09-14`). The
 *   credentials travel in the `PLAID-CLIENT-ID` / `PLAID-SECRET` headers and
 *   redirects are refused, so the secret never reaches another host. Nothing
 *   here logs; error messages never contain the access token or the secret.
 * - **Configuration is lazy and env-driven**: `PLAID_CLIENT_ID` and
 *   `PLAID_SECRET` (both required), `PLAID_ENV` (`sandbox` by default, or
 *   `production`) and the optional `PLAID_BASE_URL` override are read on EACH
 *   call — never at import time. A missing credential throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming it; an
 *   invalid `PLAID_ENV` (including the retired `development`) or a non-https
 *   `PLAID_BASE_URL` throws the same tag. The secret must belong to the
 *   environment in `PLAID_ENV`.
 * - **Sandbox needs no real bank**: in Plaid Link pick any institution and
 *   log in with `user_good` / `pass_good`.
 * - **Plaid failures throw `PlaidApiError`** with Plaid's `code`
 *   (`error_code`), `type` (`error_type`), HTTP `status` and `requestId`,
 *   after reporting the class through `trackBondFailure`. It is NOT tagged
 *   with `statusCode`, so the API middleware answers its generic 500. Branch
 *   on `code`: `ITEM_LOGIN_REQUIRED` means the user must reconnect the bank;
 *   `INVALID_ACCESS_TOKEN` means the stored token is wrong or the item was
 *   removed; `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION` means restart the
 *   sync loop from the cursor it STARTED with. `displayMessage` (when
 *   present) is safe to show the user.
 * - **`syncTransactions()` maps `/transactions/sync`**: `category` is Plaid's
 *   `personal_finance_category` as `[primary, detailed]` (the legacy
 *   `category` array only when that is absent); `currencyCode` falls back to
 *   `unofficial_currency_code`; `amount` keeps Plaid's sign (positive = money
 *   out). An empty `cursor` starts from the beginning of the history.
 * - **Webhooks: verify every one with `verifyWebhookJwt(rawBody, header)`
 *   before acting.** It checks the `Plaid-Verification` ES256 JWT (`alg`
 *   must be `ES256`, the key comes from `POST /webhook_verification_key/get`
 *   and is cached for an hour, a retired key is refused, `iat` must be under 5
 *   minutes old, and `request_body_sha256` must match the raw body), then
 *   returns the parsed body. Pass the body EXACTLY as received:
 *   `req.rawBody` in a molecule Express app (the body-parser bond captures
 *   it), `await req.text()` in a fetch-style handler — a re-serialized
 *   `req.body` never matches. A failed check throws
 *   `PlaidWebhookVerificationError` (answer 401); a failed key fetch throws
 *   `PlaidApiError` (let it 500 so Plaid retries). Webhooks can arrive more
 *   than once: make the handler idempotent (a sync from the stored cursor
 *   already is).
 * - Other Plaid endpoints: call `plaidRequest({ operation, path, body,
 *   redact })` to get the same credentials, timeout, redirect refusal,
 *   redaction and error handling instead of a hand-rolled `fetch`.
 *
 * @module
 */

export * from './browser-guard.js'
export {
  PLAID_API_VERSION,
  PLAID_BASE_URLS,
  PLAID_DEFAULT_ENV,
  PLAID_TIMEOUT_MS,
  PlaidApiError,
  type PlaidRequest,
  plaidRequest,
  resolveBaseUrl,
  resolvePlaidEnvironment,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
