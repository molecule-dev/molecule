/**
 * Email-marketing core interface for molecule.dev.
 *
 * Defines the standard interface for email-marketing providers (Mailchimp,
 * Loops, …): the contacts in your marketing audience, their subscription
 * status and tags, and events that trigger automated emails. Bond a concrete
 * provider such as `@molecule/api-email-marketing-mailchimp` or
 * `@molecule/api-email-marketing-loops` with `setProvider()`.
 *
 * This is for MARKETING email (newsletters, campaigns, nurture sequences).
 * Transactional email (password resets, receipts) goes through
 * `@molecule/api-emails`.
 *
 * @example
 * ```typescript
 * import {
 *   addTags,
 *   getContact,
 *   MarketingContactNotFoundError,
 *   requireProvider,
 *   sendEvent,
 *   setProvider,
 *   unsubscribeContact,
 *   upsertContact,
 * } from '@molecule/api-email-marketing'
 * import { provider } from '@molecule/api-email-marketing-mailchimp'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // The user ticked "Send me product news" at sign-up. Marketing sync is a
 * // side effect: never let a provider outage fail the sign-up itself.
 * try {
 *   await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     tags: ['signup-2026'],
 *   })
 * } catch (error) {
 *   console.error('Newsletter sync failed; retry later', error)
 * }
 *
 * // Later: tag the contact when they upgrade. Tags need an existing contact.
 * try {
 *   await addTags('ada@example.com', ['customer'])
 * } catch (error) {
 *   if (!(error instanceof MarketingContactNotFoundError)) throw error
 *   // They never joined the newsletter — nothing to tag.
 * }
 *
 * // Trigger an automation, if the bonded provider has events.
 * if (requireProvider().sendEvent) {
 *   await sendEvent({
 *     email: 'ada@example.com',
 *     eventName: 'trial_started',
 *     properties: { plan: 'pro' },
 *     idempotencyKey: 'trial-started-user-42',
 *   })
 * }
 *
 * // Settings page: "Unsubscribe from product news".
 * await unsubscribeContact('ada@example.com')
 * const contact = await getContact('ada@example.com') // contact?.status === 'unsubscribed'
 * ```
 * @remarks
 * - **SERVER-ONLY.** Providers authenticate with a secret API key; call them
 *   from your API, never from client code. Take the email from the signed-in
 *   user, never from the request body, so one user cannot subscribe,
 *   unsubscribe or delete another.
 * - **Consent first.** Only call `upsertContact()` for someone who opted in
 *   to marketing email. A new contact without `status` is created
 *   `'subscribed'`; an existing contact without `status` keeps its status —
 *   so a profile sync never re-subscribes someone who unsubscribed. Never
 *   pass `status: 'subscribed'` for someone who unsubscribed unless they
 *   asked to rejoin.
 * - **Contacts are keyed by `email`** (trimmed, case-insensitive). `id` is
 *   the provider's and is ignored on write. Only the fields present are
 *   written; `tags` on `upsertContact()` are ADDED, never removed — use
 *   `removeTags()`.
 * - **Missing contacts:** `getContact()` resolves `null`;
 *   `unsubscribeContact()`, `deleteContact()` and `removeTags()` resolve
 *   without creating a contact; `addTags()` and `sendEvent()` reject with
 *   `MarketingContactNotFoundError` (create the contact first).
 * - **`listId`** names the audience / mailing list; omit it for the bond's
 *   default. `properties` keys are the provider's own field names (Mailchimp
 *   merge tags such as `PLAN`, Loops property names such as `planName`) and
 *   must exist in the provider first.
 * - **Failures throw** (not configured, unreachable, rate limited, rejected)
 *   after the bond reports them to telemetry. Nothing is retried
 *   automatically: catch, log and retry later.
 * - **`sendEvent()` is optional** in the interface: the convenience function
 *   throws when the bonded provider has no events. Set `idempotencyKey` so a
 *   retry never sends twice (where the provider supports it).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
