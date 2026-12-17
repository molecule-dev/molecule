/**
 * Customer support core interface for molecule.dev.
 *
 * Defines the standard interface for support providers (Intercom, …):
 * contacts (the people you support) and conversations (their support
 * threads). Sync your users into the support tool, open a conversation from
 * your own "Contact support" form, and reply or close it from your admin
 * tools. Bond a concrete provider such as `@molecule/api-support-intercom`
 * with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   closeConversation,
 *   createConversation,
 *   getConversation,
 *   replyToConversation,
 *   setProvider,
 *   upsertContact,
 * } from '@molecule/api-support'
 * import { provider } from '@molecule/api-support-intercom'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Create or update the signed-in user's contact, keyed by YOUR user id.
 * // Store contact.id next to your user.
 * const contact = await upsertContact({
 *   externalId: 'user_123',
 *   email: 'ada@example.com',
 *   name: 'Ada Lovelace',
 *   role: 'user',
 * })
 *
 * // "Contact support" form: open a conversation as that contact.
 * const conversation = await createConversation({
 *   contactId: contact.id,
 *   subject: 'Billing question',
 *   body: 'Why was I charged twice this month?',
 * })
 *
 * // Show the thread to its contact — messages are plain text, notes excluded.
 * const thread = await getConversation(conversation.id)
 * for (const message of thread?.messages ?? []) console.log(message.authorType, message.body)
 *
 * // The contact follows up from your app.
 * await replyToConversation(conversation.id, {
 *   authorType: 'user',
 *   authorId: contact.id,
 *   body: 'Here is the invoice number: INV-0042',
 * })
 *
 * // An admin tool: reply as a teammate, leave an internal note, then close.
 * await replyToConversation(conversation.id, { authorType: 'admin', body: 'Refunded — sorry!' })
 * await replyToConversation(conversation.id, {
 *   authorType: 'admin',
 *   body: 'Duplicate charge from the retry bug',
 *   note: true,
 * })
 * await closeConversation(conversation.id)
 * ```
 * @remarks
 * - **SERVER-ONLY.** Providers authenticate with a secret API token; call
 *   them from your API, never from client code. Load a conversation for a
 *   user only after checking it belongs to THEIR contact
 *   (`conversation.contactId === user.supportContactId`), and never let a
 *   client choose the `contactId` / `authorId` it acts as.
 * - **`upsertContact()` is keyed by `externalId`** (your own user id), or by
 *   `email` when there is no `externalId`; input with neither throws instead
 *   of creating a duplicate on every call. Only the fields present are
 *   written.
 * - **Not found is `null`, failure throws.** `getContact()` and
 *   `getConversation()` resolve `null` for a missing record; the writes throw
 *   for a missing conversation. Everything throws when the provider gives no
 *   answer (not configured, unreachable, rate limited, rejected).
 * - **Ids are the provider's strings.** Store `contact.id` /
 *   `conversation.id` when you create them; your own user id goes in
 *   `externalId`, never in `id` / `contactId`.
 * - **Message bodies are plain text** and `messages` holds only what the
 *   contact can see — internal notes (`note: true`) are never returned. Render
 *   bodies as text, not HTML.
 * - **Only admins write notes**: `note: true` with `authorType: 'user'`
 *   throws.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
