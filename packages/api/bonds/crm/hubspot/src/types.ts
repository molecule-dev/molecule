/**
 * Configuration types for the HubSpot CRM provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 *
 * HubSpot returns only the properties a read asks for. The typed fields are
 * always read; list your CUSTOM properties here (by internal name) to have
 * them in `contact.properties` / `deal.properties` on every read. Properties
 * you write are read back by that write even when not listed.
 */
export interface HubSpotCrmProviderOptions {
  /** Extra contact property internal names to read (e.g. `['jobtitle', 'plan_tier']`). */
  contactProperties?: string[]
  /** Extra deal property internal names to read (e.g. `['hs_priority', 'seats']`). */
  dealProperties?: string[]
}
