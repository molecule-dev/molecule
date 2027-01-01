/**
 * Provider-agnostic inbound-emails interface for molecule.dev.
 *
 * Defines the {@link InboundEmailProvider} interface for receiving and
 * replying to email-to-ticket / email-to-reply traffic. Bond packages
 * (Mailgun Routes, SES Inbound, AgentMail, etc.) implement this interface.
 * Application code uses the convenience functions (`parseWebhookPayload`,
 * `verifySignature`, `replyTo`, `supportsReply`) which delegate to the
 * bonded provider.
 *
 * Webhook payloads vary wildly between providers; the contract here
 * normalizes them to a single {@link InboundEmail} shape so handler code
 * does not need to branch by provider.
 *
 * @example
 * ```typescript
 * import {
 *   setProvider,
 *   parseWebhookPayload,
 *   verifySignature,
 * } from '@molecule/api-emails-inbound'
 * import { provider as mailgunInbound } from '@molecule/api-emails-inbound-mailgun'
 *
 * setProvider(mailgunInbound)
 *
 * // In an HTTP handler bound to the inbound webhook URL:
 * const ok = await verifySignature(req.headers, req.rawBody)
 * if (!ok) return res.status(401).end()
 *
 * const email = await parseWebhookPayload(req.headers, req.rawBody)
 * await createTicketFromEmail(email)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Verify exact raw bytes before parsing:** call `verifySignature(headers, rawBody)`
 *   against unparsed bytes (`req.rawBody`; never re-stringified `req.body`) before
 *   `parseWebhookPayload()`. Return `401` on `false`, and let thrown `config.notConfigured`
 *   errors propagate as `503` (and provider 429/5xx errors propagate as 5xx for redelivery).
 * - **Distinguish event, message, dedup, and original reply IDs:** webhook delivery/event
 *   IDs (such as `svix-id` or `event_id`) differ per retry and are NOT dedup keys. Dedupe
 *   stored messages on stable `InboundEmail.id` (provider message ID), thread on RFC 5322
 *   `InboundEmail.messageId` / `inReplyTo` / `references` (never subject lines), and keep
 *   the original provider `InboundEmail.id` to pass back into `replyTo(original, reply)`.
 * - **Real reply API (`supportsReply()` + `replyTo()`):** check `supportsReply()` before
 *   calling `replyTo(originalEmail, reply)` (throws when unsupported). Always reply to the
 *   stored original sender (never a request-body `to` address); some bonds dispatch via
 *   `@molecule/api-emails` while mailbox providers like AgentMail use their own reply API.
 * - **Sanitize HTML and respond promptly:** never render `htmlBody` unsanitized (stored XSS);
 *   offload slow work after returning 2xx and persist attachments to upload storage.
 *
 * @e2e
 * Integration checklist (drive the real inbound endpoint against the live preview with no
 * mocks, adapt each item to this app's actual inbox/ticket/thread flows, and check every
 * box off one by one; a box you cannot check is an integration bug to fix, not a skip).
 * Post a validly signed provider webhook payload to the inbound endpoint:
 * - [ ] A signed webhook parses into normalized fields and creates the expected DB record
 *   showing up in the UI (not just HTTP 200).
 * - [ ] Threading uses `In-Reply-To`/`References` (or reply token) so follow-ups join the
 *   existing thread without leaking across users.
 * - [ ] Attachments decode from `attachments[].contentBase64` into app upload storage.
 * - [ ] Re-POSTing the same webhook is idempotent (deduped on `InboundEmail.id`, one row).
 * - [ ] Forged or stale signatures return `401` with no row; missing signing secret returns
 *   `503`; `htmlBody` is sanitized or rendered as plain text (no stored XSS).
 *
 * @module
 */

// Type exports
export * from './browser-guard.js'
export * from './types.js'

// Provider exports
export * from './provider.js'
