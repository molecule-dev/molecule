/**
 * CRM core interface for molecule.dev.
 *
 * Defines the standard interface for CRM providers (HubSpot, …): contacts
 * (people) and deals (sales opportunities). Sync your users into the CRM as
 * contacts and record purchases or sales conversations as deals. Bond a
 * concrete provider such as `@molecule/api-crm-hubspot` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   createDeal,
 *   findContactByEmail,
 *   requireProvider,
 *   setProvider,
 *   updateDeal,
 *   upsertContact,
 * } from '@molecule/api-crm'
 * import { provider } from '@molecule/api-crm-hubspot'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // After sign-up: create or update the contact, keyed by email. Only the
 * // fields you pass are written; store contact.id next to your user.
 * const contact = await upsertContact({
 *   email: 'ada@example.com',
 *   firstName: 'Ada',
 *   lastName: 'Lovelace',
 *   lifecycleStage: 'lead',
 *   properties: { plan_tier: 'pro' },
 * })
 *
 * // Record a sale. `stage` is the pipeline stage's internal id, not its label.
 * const deal = await createDeal({
 *   name: 'Pro plan — Ada Lovelace',
 *   stage: 'appointmentscheduled',
 *   amount: 1200,
 *   currency: 'USD',
 *   contactIds: [contact.id],
 * })
 * await updateDeal(deal.id, { stage: 'closedwon' })
 *
 * // A missing record is null, not an error.
 * const existing = await findContactByEmail('ada@example.com')
 *
 * // The rest of the interface is on the provider, e.g. paging through deals.
 * let cursor: string | undefined
 * do {
 *   const page = await requireProvider().listDeals({ stage: 'closedwon', cursor })
 *   for (const won of page.items) console.log(won.name, won.amount)
 *   cursor = page.nextCursor
 * } while (cursor)
 * ```
 * @remarks
 * - **SERVER-ONLY.** The provider authenticates with a secret CRM token;
 *   call it from your API, never from client code. Never let a client pick
 *   the email or id it writes to without checking it belongs to them.
 * - **`upsertContact()` is keyed by `email`** (case-insensitive) and requires
 *   it: input without an email throws instead of creating a duplicate on
 *   every call. Only the fields present are written — an absent field keeps
 *   the CRM's value, and `null` in `properties` clears that property.
 * - **Not found is `null`, failure throws.** `getContact()`,
 *   `findContactByEmail()` and `getDeal()` resolve `null` for a missing
 *   record; `deleteContact()` resolves when the contact is gone, even if it
 *   never existed. Everything throws when the CRM gives no answer (not
 *   configured, unreachable, rate limited, rejected). CRM sync is usually a
 *   side effect: catch and log it so a CRM outage never fails your user's
 *   sign-up or checkout, and retry it later.
 * - **Ids are the CRM's strings.** Store `contact.id` / `deal.id` when you
 *   create the record; never invent one or pass an email where an id is
 *   expected.
 * - **Stages, pipelines, lifecycle stages and property keys are the CRM's
 *   INTERNAL names**, not the labels shown in its UI (HubSpot: stage
 *   `'closedwon'`, pipeline `'default'`, property `'jobtitle'`).
 * - **`updateDeal()` with `contactIds` / `companyIds` replaces the
 *   associations** with exactly that list; omit the field to keep them. A
 *   deal read from the CRM always carries both lists (empty when none).
 * - **Paging:** pass `nextCursor` back as `cursor` until it is absent. It is
 *   opaque — never build one.
 * - **Custom property values come back as the CRM reports them** (HubSpot:
 *   strings), even when you wrote a number or boolean.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
