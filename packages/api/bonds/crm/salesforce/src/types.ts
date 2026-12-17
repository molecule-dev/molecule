/**
 * Configuration types for the Salesforce CRM provider.
 *
 * @module
 */

/**
 * Salesforce fields behind the core fields that have NO standard Salesforce
 * field. Each is a field API name (e.g. `'Company__c'`). A core field whose
 * entry is absent is never read, and writing it throws a `TypeError` that
 * names this option — it is never silently dropped.
 */
export interface SalesforceFieldMap {
  /**
   * Contact text field for `CrmContact.company` (Salesforce contacts have no
   * free-text company field). When absent, reads report the name of the
   * contact's linked Account instead.
   */
  company?: string
  /** Contact field for `CrmContact.lifecycleStage` (e.g. a custom picklist `'Lifecycle_Stage__c'`). */
  lifecycleStage?: string
  /**
   * Opportunity field for `CrmDeal.pipeline` — `'RecordTypeId'` when your
   * sales processes are Opportunity record types (the field exists only in
   * orgs that define them).
   */
  pipeline?: string
  /**
   * Opportunity field for `CrmDeal.currency` — `'CurrencyIsoCode'`, which
   * exists only in multi-currency orgs. Leave it out in a single-currency
   * org: amounts are then in the org's currency.
   */
  currency?: string
}

/**
 * Options for `createProvider()`.
 *
 * SOQL returns only the fields a query selects. The typed fields are always
 * read; list your other fields here (by API name) to have them in
 * `contact.properties` / `deal.properties` on every read. Fields you write
 * are read back by that write even when not listed.
 */
export interface SalesforceCrmProviderOptions {
  /** Salesforce fields behind the core fields that have no standard field. */
  fieldMap?: SalesforceFieldMap
  /** Extra Contact field API names to read (e.g. `['Title', 'Plan_Tier__c']`). */
  contactFields?: string[]
  /** Extra Opportunity field API names to read (e.g. `['Probability', 'Seats__c']`). */
  dealFields?: string[]
}
