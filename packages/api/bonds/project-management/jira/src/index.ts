/**
 * Jira Cloud project management provider for molecule.dev.
 *
 * @see https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/
 *
 * @example
 * ```typescript
 * import { addComment, createIssue, listTeams, setProvider } from '@molecule/api-project-management'
 * import { provider, verifyWebhookSignature } from '@molecule/api-project-management-jira'
 *
 * // Bond Jira once at startup (reads JIRA_DOMAIN, JIRA_EMAIL and JIRA_API_TOKEN on each call).
 * setProvider(provider)
 *
 * // A bug-report route: the server picks the Jira project; wrap the call so a
 * // Jira outage never fails the user's request.
 * try {
 *   const team = (await listTeams()).find((t) => t.key === 'ENG') // a Jira project
 *   if (team) {
 *     const issue = await createIssue({
 *       teamId: team.id, // the project's numeric id ("10000"), never its key
 *       title: 'Checkout button does nothing on Safari',
 *       description: 'Reported from the in-app form.\n\nSteps:\n1. Open checkout',
 *       priority: 2, // written as Jira's "High"
 *     })
 *     await addComment(issue.id, 'User agent: Safari 19 on macOS.')
 *   }
 * } catch (error) {
 *   console.error('Filing the issue failed; retry later', error)
 * }
 *
 * // Webhook route: verify against the RAW body.
 * // app.post('/webhooks/jira', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"webhookEvent":"jira:issue_created","timestamp":1766000000000}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["x-hub-signature"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Jira Cloud REST API v3 with the
 *   runtime's global `fetch`** (`https://<JIRA_DOMAIN>/rest/api/3`, 15 s
 *   timeout, `redirect: 'error'` so the credentials are never replayed to
 *   another host), and verifies webhooks with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `JIRA_DOMAIN`, `JIRA_EMAIL`,
 *   `JIRA_API_TOKEN` and the optional `JIRA_BASE_URL` are read on EACH call —
 *   never at import time. A missing one throws a tagged config-missing error
 *   (clean 503 / `config.notConfigured`) naming it. `JIRA_DOMAIN` must be the
 *   bare hostname (`acme.atlassian.net`): a scheme, credentials, a port, a
 *   path, a query or a fragment throws a plain `Error` naming the fix.
 *   `JIRA_BASE_URL` is the FULL v3 base URL (https only, except on
 *   localhost; no credentials, query or fragment). The token is sent with
 *   `JIRA_EMAIL` as HTTP Basic auth; a token given as `Bearer <token>` (an
 *   OAuth 2.0 access token — set `JIRA_BASE_URL` to
 *   `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3`) is sent as a
 *   Bearer token and `JIRA_EMAIL` is not used.
 * - **How Jira maps to the interface:** a **Jira project is a `PmTeam`**
 *   (`key` is the project key that prefixes issue keys); a **Jira epic** (an
 *   issue at hierarchy level 1, under any name) **is a `PmProject`**, and
 *   `projectId` puts an issue under that epic (Jira's `parent`). `stateId` is
 *   a Jira status id. `assigneeId` is an Atlassian account id. **A Jira label
 *   is its own id:** `labelIds` takes label strings without spaces (`['bug']`)
 *   and `issue.labels` returns the same strings. Sub-tasks carry no
 *   `projectId` (their parent is an issue, not an epic).
 * - **Ids are checked before any request.** `teamId`, `stateId` and
 *   `projectId` must be Jira's numeric ids (digits), `assigneeId` an account
 *   id; anything else (a project key such as `ENG`, a status name, an email)
 *   throws a `TypeError` naming where the right id comes from. Issues may be
 *   addressed by id or by key (`ENG-123`) in `getIssue()`, `updateIssue()`,
 *   `deleteIssue()` and `addComment()`. Unknown input fields (`labels`,
 *   `status`, `issuetype`, …) throw a `TypeError` naming the right field.
 * - **Issue type:** `createIssue()` uses the project's standard issue type
 *   named "Task", or its first standard type when it has none (one extra
 *   `GET /project/{id}` per create).
 * - **Status changes are workflow transitions.** `stateId` (on create or
 *   update) moves the issue through the transition that reaches that status.
 *   On update the transition is found BEFORE anything is written: when none
 *   reaches it, `JiraApiError` lists the reachable states and the issue is
 *   unchanged. Jira always creates an issue in its first status, so on create
 *   the move happens after the issue exists; if it (or any later step) fails,
 *   the `JiraApiError` carries `issueId` — the issue exists, so do not create
 *   it again.
 * - **Priority** is written as Jira's default priority names (`1` Highest,
 *   `2` High, `3` Medium, `4` Low) and read back from them (also Blocker /
 *   Critical → 1, Major → 2, Minor / Trivial / Lowest → 4). `0` on create
 *   leaves Jira's default priority; on update it clears the priority (Jira
 *   refuses that when the field is required). A priority name outside these
 *   reads back as no `priority`.
 * - **Descriptions and comments are plain text ↔ Atlassian Document Format.**
 *   Blank lines separate paragraphs and single line breaks are kept, so text
 *   written here reads back unchanged; Markdown is sent as typed (not
 *   rendered). Rich Jira content reads back as text: lists as `- item` /
 *   `1. item`, mentions, emoji, links, dates and statuses as their visible
 *   text. A blank description is left out on create and clears it on update.
 * - **JQL is built only from checked values:** numeric ids are digits-only
 *   bare numbers and every string is double-quoted with `\` and `"` escaped
 *   (`jqlString()`), so no filter value can change the query.
 *   `listIssues()` returns one page, newest first (`ORDER BY created DESC`;
 *   with no filter the query is `project IS NOT EMPTY`, since Jira refuses an
 *   unbounded search): `limit` defaults to 50 and is clamped to 1–100;
 *   `nextCursor` is Jira's `nextPageToken`.
 * - **Reads:** `listTeams()` returns every project the account can browse
 *   (ordered by key); `listProjects()` returns every epic (newest first,
 *   status name as `state`) or the first `limit`. `getIssue()` resolves
 *   `null` on HTTP 404 (Jira answers the same for an issue the account cannot
 *   see) or for a value that cannot be an issue id. Timestamps are ISO 8601
 *   UTC; `url` is `https://<JIRA_DOMAIN>/browse/<key>`.
 * - **`deleteIssue()` deletes permanently** and resolves when the issue is
 *   already gone. An issue with sub-tasks is refused by Jira (HTTP 400): sub-
 *   tasks are never deleted implicitly.
 * - **Failures throw `JiraApiError`** — a non-2xx response, a network failure
 *   or timeout, or an unreadable body — carrying `status`, Jira's
 *   `errorMessages` and per-field `fieldErrors`, `retryAfterSeconds` and
 *   `operation`, after reporting the class through `trackBondFailure`. It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500. Nothing is retried automatically: on
 *   HTTP 429, back off for `retryAfterSeconds` and retry.
 * - **`jiraRequest()` reaches the rest of the REST API** with the same auth,
 *   timeout and error handling. URL-encode every value you put in `path`,
 *   pass query values in `query`, and build JQL with `jqlString()`.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, secret?)`** checks
 *   `X-Hub-Signature: sha256=<hex>` (HMAC-SHA256 of the raw body) with
 *   `JIRA_WEBHOOK_SECRET` (or `secret`), compared with `timingSafeEqual`. It
 *   returns `false` for any bad request and throws only for server mistakes
 *   (no secret, a parsed body). Jira retries a delivery with the same body, so
 *   a valid request can arrive more than once: when an event must not run
 *   twice, skip a signature value you already processed (it is bound to the
 *   body; unsigned headers can be changed by whoever resends the request).
 *
 * @module
 */

export type { AdfDocument, AdfNode } from './adf.js'
export { adfToText, textToAdf } from './adf.js'
export * from './browser-guard.js'
export type { JiraMethod, JiraRequest } from './client.js'
export { JIRA_TIMEOUT_MS, JiraApiError, jiraRequest } from './client.js'
export { JIRA_API_PATH } from './config.js'
export { JIRA_PREFERRED_ISSUE_TYPE } from './issues.js'
export { jqlString } from './jql.js'
export { JIRA_PRIORITY_NAMES } from './mapping.js'
export * from './provider.js'
export * from './secrets.js'
export { JIRA_DEFAULT_ISSUE_PAGE_SIZE, JIRA_MAX_ISSUE_PAGE_SIZE } from './validation.js'
export * from './webhook.js'
