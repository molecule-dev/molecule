/**
 * AgentMail inbound-email provider for molecule.dev.
 *
 * Implements `@molecule/api-emails-inbound`'s `InboundEmailProvider`
 * interface against AgentMail's `message.received` webhook. Verifies the
 * Svix signature headers (`svix-id` / `svix-timestamp` / `svix-signature`,
 * HMAC-SHA256 over `id.timestamp.body` keyed by the `whsec_` secret) with
 * replay protection, normalizes the JSON payload, hydrates through the
 * AgentMail API what the webhook leaves out (attachment bytes; bodies over
 * the 1 MB cap), and replies through AgentMail's own reply endpoint. Built
 * on the global `fetch` with no vendor SDK.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Distinguish event, message, dedup, and reply IDs + real reply API:** `event_id` and
 *   `svix-id` identify one delivery (not dedup keys). `InboundEmail.id` is AgentMail's
 *   verbatim bracketed `message_id` (`<...>`) used for BOTH retry deduplication AND
 *   `replyTo(email, reply)` (`POST /v0/inboxes/{inbox_id}/messages/{message_id}/reply`, not
 *   `@molecule/api-emails`); `InboundEmail.messageId` is unwrapped for threading. Set
 *   `AGENTMAIL_INBOX_ID` for cross-request/post-restart replies.
 * - **Public webhook and raw body:** mount outside auth middleware and pass exact raw
 *   bytes (`req.rawBody` or `express.raw({ type: 'application/json' })`) to
 *   `verifySignature()` (throws `config.notConfigured` 503 if `AGENTMAIL_WEBHOOK_SECRET` is
 *   unset; resolves `false` 401 on bad/stale signatures). Subscribe to `message.received*` only.
 * - **Hydration and rate limits:** `parseWebhookPayload()` fetches bodies (>1 MB) and
 *   attachments via `AGENTMAIL_API_KEY` (reading both `from` and `from_`). Let
 *   `AgentMailApiError` (429/5xx) propagate as 5xx so AgentMail redelivers instead of dropping.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-emails-inbound'
 * import { provider as agentMailInbound } from '@molecule/api-emails-inbound-agentmail'
 *
 * setProvider(agentMailInbound)
 * ```
 *
 * @module
 */

export * from './api.js'
export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './utilities.js'
