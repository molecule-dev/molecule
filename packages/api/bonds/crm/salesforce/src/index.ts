/**
 * Salesforce CRM provider for molecule.dev.
 *
 * @see https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/
 *
 * @example
 * ```typescript
 * import { createDeal, setProvider, upsertContact } from '@molecule/api-crm'
 * import { createProvider, createTask } from '@molecule/api-crm-salesforce'
 *
 * // Bond Salesforce once at startup (reads SALESFORCE_* on each call). Map the
 * // core fields Salesforce has no standard field for, and list extra fields to read.
 * setProvider(
 *   createProvider({
 *     fieldMap: { company: 'Company__c', currency: 'CurrencyIsoCode' },
 *     contactFields: ['Title'],
 *   }),
 * )
 *
 * // After sign-up: create or update the contact by email. Wrap CRM sync so a
 * // Salesforce outage never fails the sign-up itself.
 * try {
 *   const contact = await upsertContact({
 *     email: 'ada@example.com',
 *     firstName: 'Ada',
 *     lastName: 'Lovelace',
 *     company: 'Analytical Engines',
 *     properties: { Title: 'CTO' },
 *   })
 *   const deal = await createDeal({
 *     name: 'Pro plan — Ada Lovelace',
 *     stage: 'Closed Won', // the StageName picklist API value
 *     amount: 1200,
 *     currency: 'USD', // needs fieldMap.currency (multi-currency orgs only)
 *     closeDate: '2026-12-17',
 *     contactIds: [contact.id],
 *   })
 *   // Beyond the core interface: log a follow-up task on the contact and deal.
 *   await createTask({ subject: 'Onboarding call', whoId: contact.id, whatId: deal.id })
 * } catch (error) {
 *   console.error('CRM sync failed; retry later', error)
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Salesforce REST API (v62.0 by default)
 *   with the runtime's global `fetch`** at
 *   `<SALESFORCE_INSTANCE_URL>/services/data/v62.0` (15 s timeout,
 *   `redirect: 'error'` so the bearer token is never replayed to another host).
 * - **Configuration is lazy and env-driven**, read on EACH call — never at
 *   import time. `SALESFORCE_INSTANCE_URL` is your bare My Domain URL
 *   (`https://acme.my.salesforce.com`; `https://` is required, plain `http://`
 *   only for localhost). Authenticate with `SALESFORCE_CLIENT_ID` +
 *   `SALESFORCE_CLIENT_SECRET` (the OAuth client credentials grant, or the
 *   refresh-token grant when `SALESFORCE_REFRESH_TOKEN` is also set) or with a
 *   bare `SALESFORCE_ACCESS_TOKEN`. Client credentials win when both are set:
 *   their token is cached in memory and renewed once on a 401, while a bare
 *   token fails for good when its session expires. The token is only ever
 *   sent to the configured URL (the token response's `instance_url` is
 *   ignored). `SALESFORCE_API_VERSION` (e.g. `62.0`) and `SALESFORCE_BASE_URL`
 *   (an egress proxy or test double that replaces the instance URL) are
 *   optional. A missing value throws a tagged config-missing error (clean
 *   503 / `config.notConfigured`) naming the variable to set.
 * - **Mapping:** contacts are `Contact` records (`Email`, `FirstName`,
 *   `LastName`, `Phone`); deals are `Opportunity` records (`Name`,
 *   `StageName`, `Amount`, `CloseDate`); `contactIds` are the opportunity's
 *   contact roles (`OpportunityContactRole`), and `companyIds` is its one
 *   `AccountId` (Account ids, at most one — more throws a `TypeError`).
 *   `createTask()` and `createNote()` add `Task` and `Note` records.
 * - **Core fields with no standard Salesforce field must be mapped** with
 *   `createProvider({ fieldMap })`: `company` (contacts have no free-text
 *   company field; unmapped, reads report the linked Account's name),
 *   `lifecycleStage`, `pipeline` (`'RecordTypeId'` when sales processes are
 *   record types) and `currency` (`'CurrencyIsoCode'`, multi-currency orgs
 *   only). Writing an unmapped one throws a `TypeError` naming the option —
 *   it is never silently dropped.
 * - **Salesforce requires a last name and a close date.** A contact created
 *   without `lastName` gets `'[not provided]'` (the placeholder Salesforce's
 *   own Web-to-Lead uses), which reads back as no `lastName`; a deal created
 *   without `closeDate` gets today's date (UTC). `createDeal()` requires
 *   `name` and `stage` (the `StageName` picklist API value, e.g.
 *   `'Prospecting'`, `'Closed Won'`).
 * - **`upsertContact()` looks the email up with SOQL** (case-insensitive;
 *   the oldest contact wins when several share it) and updates that contact,
 *   or creates one. Salesforce has no unique email key, so two FIRST-time
 *   upserts of one email racing each other can create two contacts — turn on
 *   a duplicate rule on `Contact.Email` that blocks, and the bond then
 *   updates the existing contact instead. The email is trimmed and
 *   lower-cased; input without one throws a `TypeError`. Every write is read
 *   back, so the result has every stored field.
 * - **Reads are SOQL, never SOSL search**: a record is visible the moment the
 *   write returns, and `listDeals({ stage })` has no indexing delay.
 * - **SOQL injection is impossible by construction.** Every value in a query
 *   is a quoted literal whose `\` and `'` are escaped, a validated id, or a
 *   validated field API name; a value with a control character throws a
 *   `TypeError`. `escapeSoqlString()` / `soqlString()` are exported for your
 *   own queries through `salesforceRequest()`.
 * - **Ids are Salesforce record ids** (15 or 18 characters; results are
 *   always 18). Each is checked against its object's key prefix (`003`
 *   Contact, `006` Opportunity, `001` Account): getters resolve `null` for
 *   anything else, and `deleteContact()` / `updateDeal()` / the id lists
 *   throw a `TypeError` (an email passed as an id is called out by name).
 * - **`deleteContact()` moves the contact to the Recycle Bin** (restorable
 *   for 15 days). It is not a GDPR erasure.
 * - **`updateDeal()` with `contactIds` replaces the contact roles**: it adds
 *   the missing ones, then removes the rest (batched through sObject
 *   Collections, all-or-none per batch of 200). `createDeal()` deletes the
 *   new opportunity again if linking its contacts fails.
 * - **Paging is by id** (`WHERE Id > cursor ORDER BY Id`), so it has no
 *   offset limit and no expiring server cursor. Page sizes are clamped to
 *   1–200 (default 100).
 * - **Field values keep their JSON type.** Numbers, booleans and `null`
 *   (which clears a field) are sent as-is, and custom fields come back as
 *   Salesforce reports them (numbers stay numbers), keyed by the field's own
 *   API-name casing. Relationship and compound fields are left out of
 *   `properties`. Custom fields are read only when listed in
 *   `createProvider({ contactFields, dealFields })` or just written.
 * - **Failures throw `SalesforceApiError`** — non-2xx, network failure,
 *   timeout, a failed token request, or an unreadable body — carrying
 *   `status`, Salesforce's `errorCode` (`REQUIRED_FIELD_MISSING`,
 *   `INVALID_FIELD`, `REQUEST_LIMIT_EXCEEDED`, …), `fields` and `operation`,
 *   after reporting the class through `trackBondFailure`. The daily API limit
 *   is status 403 `REQUEST_LIMIT_EXCEEDED`. It is deliberately NOT tagged
 *   with `statusCode` / `errorKey`, so the API middleware returns its generic
 *   500. Nothing is retried automatically except the one token renewal.
 *
 * @module
 */

export * from './activities.js'
export { clearSalesforceTokenCache } from './auth.js'
export * from './browser-guard.js'
export type { SalesforceRequest, SalesforceResponse } from './client.js'
export { salesforceRequest } from './client.js'
export { SALESFORCE_DEFAULT_API_VERSION, SALESFORCE_TIMEOUT_MS } from './config.js'
export { SalesforceApiError } from './errors.js'
export {
  SALESFORCE_DEFAULT_PAGE_SIZE,
  SALESFORCE_LAST_NAME_PLACEHOLDER,
  SALESFORCE_MAX_PAGE_SIZE,
} from './mapping.js'
export * from './provider.js'
export * from './secrets.js'
export { escapeSoqlString, soqlString, toId18 } from './soql.js'
export * from './types.js'
