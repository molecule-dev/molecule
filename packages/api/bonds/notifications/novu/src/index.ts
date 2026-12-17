/**
 * Novu notifications provider for molecule.dev.
 *
 * Delivers notifications through Novu workflows (email, SMS, push, chat and
 * in-app, whatever steps the workflow has) over Novu's REST API v1, and
 * wraps Novu's subscriber and in-app feed endpoints.
 *
 * @see https://docs.novu.co/api-reference/overview
 *
 * @example
 * ```typescript
 * import { notifyAll, setProvider } from '@molecule/api-notifications'
 * import { provider } from '@molecule/api-notifications-novu'
 *
 * setProvider('novu', provider)
 *
 * // Triggers NOVU_WORKFLOW_ID for NOVU_SUBSCRIBER_ID with { subject, body } as payload.
 * await notifyAll({ subject: 'Deploy finished', body: 'Version 2.0 is live.' })
 *
 * // Or route one notification to a specific workflow and subscriber.
 * await notifyAll({
 *   subject: 'New comment',
 *   body: 'Ada replied to your post.',
 *   metadata: { novu: { workflowId: 'comment-added', to: 'user-123' } },
 * })
 *
 * await provider.trigger({
 *   workflowId: 'welcome',
 *   to: { subscriberId: 'user-123', email: 'ada@example.com', firstName: 'Ada' },
 *   payload: { plan: 'pro' },
 * })
 *
 * const unread = await provider.listNotifications('user-123', { read: false })
 * await provider.markNotifications(
 *   'user-123',
 *   unread.data.map((notification) => notification.id),
 *   'read',
 * )
 * ```
 *
 * @remarks
 * - **Novu has no "send a message" call — every delivery is a workflow
 *   trigger for a subscriber or topic.** `send()` needs a workflow ID and a
 *   recipient: `notification.metadata.novu.workflowId` / `.to`, else
 *   `createProvider({ workflowId, to })`, else `NOVU_WORKFLOW_ID` /
 *   `NOVU_SUBSCRIBER_ID`. It sends `{ subject, body }` as the payload (plus
 *   `metadata.novu.payload`), so the workflow's steps must use
 *   `{{payload.subject}}` and `{{payload.body}}`. No other `metadata` is
 *   forwarded to Novu.
 * - **`send()` never throws — it fails open** like every notifications
 *   channel: a missing key, workflow or recipient, a Novu error or a timeout
 *   all resolve to `{ success: false, error }`. Every other method throws.
 * - **HTTP 201 is not delivery.** Novu acknowledges triggers for inactive
 *   workflows (`trigger_not_active`, common in a fresh environment) or
 *   workflows with no steps, and delivers nothing. `trigger()` throws
 *   `NovuTriggerError` unless the status is `processed`, and `send()` reports
 *   it as a failure; `bulkTrigger()` (at most 100 per call) returns one result
 *   per trigger, so check each `status`. Delivery itself is asynchronous.
 * - **API keys belong to one environment** (Development or Production).
 *   Workflows and subscribers do not cross environments, so an unknown
 *   workflow (422) or subscriber (404) usually means the other environment's
 *   key. Novu authenticates with `Authorization: ApiKey <key>`, not `Bearer`.
 * - **EU accounts must set `NOVU_BASE_URL=https://eu.api.novu.co`**; a key
 *   from one region gets 401 in the other. `/v1` is appended for you, and a
 *   base URL that already ends in `/v1` also works. Self-hosted Novu: set the
 *   API's URL.
 * - **Configuration is lazy**: the key, base URL, default workflow and
 *   default recipient are read on every call, never at import time. A missing
 *   `NOVU_API_KEY` throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`), never an opaque Novu 401.
 * - **Errors**: a non-2xx answer throws `NovuApiError` (`status`, `code`,
 *   `body`, `retryAfter` on 429), deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing Novu's status. A request slower than `timeoutMs` (default 10 s)
 *   throws `NovuTimeoutError`; a 2xx body without the expected data throws
 *   `NovuResponseError`.
 * - Putting a subscriber object (with `subscriberId`) in `to` creates or
 *   updates that subscriber on the fly; `identifySubscriber()` does the same
 *   explicitly. Subscriber IDs are YOUR IDs (usually the user ID).
 * - Pages are zero-based; Novu caps `limit` at 100, and `getUnseenCount()`
 *   counts at most 100.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
