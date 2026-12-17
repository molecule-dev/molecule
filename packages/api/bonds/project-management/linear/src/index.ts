/**
 * Linear project management provider for molecule.dev.
 *
 * @see https://linear.app/developers/graphql
 *
 * @example
 * ```typescript
 * import { addComment, createIssue, listTeams, setProvider } from '@molecule/api-project-management'
 * import { provider, verifyWebhookSignature } from '@molecule/api-project-management-linear'
 *
 * // Bond Linear once at startup (reads LINEAR_API_KEY on each call).
 * setProvider(provider)
 *
 * // A bug-report route: the server picks the team; wrap the call so a Linear
 * // outage never fails the user's request.
 * try {
 *   const team = (await listTeams()).find((t) => t.key === 'ENG')
 *   if (team) {
 *     const issue = await createIssue({
 *       teamId: team.id, // the team's UUID, never its key
 *       title: 'Checkout button does nothing on Safari',
 *       description: 'Reported from the in-app form.',
 *       priority: 2,
 *     })
 *     await addComment(issue.id, 'User agent: Safari 19 on macOS.')
 *   }
 * } catch (error) {
 *   console.error('Filing the issue failed; retry later', error)
 * }
 *
 * // Webhook route: verify against the RAW body.
 * // app.post('/webhooks/linear', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"action":"create","type":"Issue","webhookTimestamp":1766000000000}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["linear-signature"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to Linear's GraphQL API with the runtime's
 *   global `fetch`** (`https://api.linear.app/graphql`, 15 s timeout,
 *   `redirect: 'error'` so the key is never replayed to another host), and
 *   verifies webhooks with `node:crypto`. Every document is static and every
 *   value travels in GraphQL `variables`, so no title, description or id can
 *   change a query.
 * - **Configuration is lazy and env-driven**: `LINEAR_API_KEY` and the
 *   optional `LINEAR_BASE_URL` (the FULL endpoint URL; https only, except on
 *   localhost) are read on EACH call — never at import time. A missing key
 *   throws a tagged config-missing error (clean 503 / `config.notConfigured`)
 *   naming `LINEAR_API_KEY`. A personal API key (`lin_api_…`) is sent as-is
 *   in `Authorization`, as Linear requires; an OAuth access token
 *   (`lin_oauth_…`, or any value given as `Bearer <token>`) is sent as
 *   `Bearer <token>`.
 * - **Ids are UUIDs.** `teamId`, `stateId`, `projectId`, `assigneeId` and
 *   `labelIds` must be Linear UUIDs; anything else (a team key such as `ENG`,
 *   a state name, an email, a label name) throws a `TypeError` naming where
 *   the right id comes from — before any request. Issues may also be
 *   addressed by identifier (`ENG-123`) in `getIssue()`, `updateIssue()`,
 *   `deleteIssue()` and `addComment()`. Unknown input fields (`labels`,
 *   `state`, `assignee`, …) throw a `TypeError` naming the right field.
 * - **`getIssue()` resolves `null`** when Linear answers "entity not found"
 *   (Linear answers the same for an issue the key cannot see) or the value
 *   cannot be an issue id. **`deleteIssue()` moves the issue to Linear's
 *   trash** (restorable for 30 days) and resolves when it is already gone.
 *   `updateIssue()` and `addComment()` on a missing issue throw.
 * - **Reads:** `listTeams()` returns every team; `listProjects()` returns
 *   every unarchived project (newest first, `status.name` as `state`) or the
 *   first `limit`. `listIssues()` returns one page of unarchived issues,
 *   newest first: `limit` defaults to 50 and is clamped to 1–100 so a page
 *   stays inside Linear's query complexity limit. An issue read always
 *   carries `labels` (up to 50 names; empty when none) and `priority` as
 *   Linear reports it.
 * - **Failures throw `LinearApiError`** — a GraphQL `errors` array (checked
 *   even on HTTP 200, and even with partial data), a non-2xx response, a
 *   network failure or timeout, a mutation answering `success: false`, or an
 *   unreadable body — carrying `status`, Linear's `code` / `type` (e.g.
 *   `RATELIMITED`, `AUTHENTICATION_ERROR`, `INPUT_ERROR`), every GraphQL
 *   error in `errors`, `retryAfterSeconds` and `operation`, after reporting
 *   the class through `trackBondFailure`. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500.
 *   Nothing is retried automatically: on `RATELIMITED`, back off and retry.
 * - **`linearRequest()` reaches the rest of Linear's API** with the same
 *   auth, timeout and error handling. Pass every value in `variables` —
 *   never build the document from input.
 * - **`verifyWebhookSignature(rawBody, signature, secret?, options?)`**
 *   checks `Linear-Signature` (hex HMAC-SHA256 of the raw body) with
 *   `LINEAR_WEBHOOK_SECRET` (or `secret`), compared with `timingSafeEqual`,
 *   and by default rejects a request whose signed `webhookTimestamp` is more
 *   than one minute from now (`options.toleranceMs`; `false` turns the replay
 *   guard off). It returns `false` for any bad request and throws only for
 *   server mistakes (no secret, a parsed body). A valid request can still be
 *   resent within the window: when an event must not run twice, skip a
 *   `Linear-Signature` value you already processed (it is bound to the body;
 *   an unsigned header such as `Linear-Delivery` can be changed by whoever
 *   resends the request).
 *
 * @module
 */

export * from './browser-guard.js'
export type { LinearGraphQLErrorInfo, LinearRequest } from './client.js'
export {
  LINEAR_DEFAULT_BASE_URL,
  LINEAR_TIMEOUT_MS,
  LinearApiError,
  linearRequest,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export { LINEAR_DEFAULT_ISSUE_PAGE_SIZE, LINEAR_MAX_ISSUE_PAGE_SIZE } from './validation.js'
export * from './webhook.js'
