/**
 * Type definitions for the CRM core interface.
 *
 * @module
 */

/**
 * A custom CRM property value.
 *
 * On WRITE, `null` clears the property in the CRM; a key that is absent (or
 * `undefined`) leaves it untouched. On READ, values are what the provider
 * reports — HubSpot reports every property as a string (or `null`), so
 * convert numbers and booleans yourself (`Number(value)`, `value === 'true'`).
 */
export type CrmPropertyValue = string | number | boolean | null

/**
 * Custom CRM properties keyed by the provider's INTERNAL property name (e.g.
 * HubSpot's `jobtitle`, `hs_lead_status`, or a custom `plan_tier`) — never the
 * label shown in the CRM's UI.
 */
export type CrmProperties = Record<string, CrmPropertyValue>

/**
 * A contact (a person) in the CRM.
 */
export interface CrmContact {
  /**
   * The CRM's own record id (HubSpot: a numeric string such as `'51'`).
   * Assigned by the CRM — store it next to your user to read, update or
   * delete the contact later.
   */
  id: string
  /**
   * Primary email address. The key `upsertContact()` matches existing
   * contacts on, compared case-insensitively.
   */
  email?: string
  /** First name. */
  firstName?: string
  /** Last name. */
  lastName?: string
  /** Phone number, as entered (E.164 such as `'+14155550100'` is the safest format). */
  phone?: string
  /**
   * Company NAME as free text on the contact. It does not create or link a
   * company record.
   */
  company?: string
  /**
   * Lifecycle stage as the provider's internal value (HubSpot: `'subscriber'`,
   * `'lead'`, `'marketingqualifiedlead'`, `'salesqualifiedlead'`,
   * `'opportunity'`, `'customer'`, `'evangelist'`, `'other'`).
   */
  lifecycleStage?: string
  /**
   * Custom properties without a typed field above, keyed by internal property
   * name. A typed field always wins over the same property set here.
   */
  properties?: CrmProperties
  /** When the CRM created the record (ISO 8601). */
  createdAt?: string
  /** When the CRM last modified the record (ISO 8601). */
  updatedAt?: string
}

/**
 * The fields `upsertContact()` writes. `email` is REQUIRED at runtime: it is
 * the key an existing contact is matched on, so providers reject input
 * without one instead of creating a duplicate on every call.
 */
export type CrmContactInput = Omit<CrmContact, 'id' | 'createdAt' | 'updatedAt'>

/**
 * A company (an organization) in the CRM.
 */
export interface CrmCompany {
  /** The CRM's own record id. */
  id: string
  /** Company name. */
  name: string
  /** Primary website domain (e.g. `'example.com'`, no scheme). */
  domain?: string
  /** Industry as the provider's internal value. */
  industry?: string
  /** Custom properties, keyed by internal property name. */
  properties?: CrmProperties
  /** When the CRM created the record (ISO 8601). */
  createdAt?: string
  /** When the CRM last modified the record (ISO 8601). */
  updatedAt?: string
}

/**
 * A deal (a sales opportunity) in the CRM.
 */
export interface CrmDeal {
  /** The CRM's own record id (HubSpot: a numeric string). */
  id: string
  /** Deal name. */
  name: string
  /**
   * The pipeline stage's INTERNAL id — never its label. HubSpot's default
   * pipeline uses ids such as `'appointmentscheduled'`, `'qualifiedtobuy'`,
   * `'closedwon'` and `'closedlost'`; custom pipelines use numeric ids. The
   * stage must belong to `pipeline`.
   */
  stage: string
  /**
   * The pipeline's internal id (HubSpot's default pipeline is `'default'`).
   * When omitted on create, the CRM uses its default pipeline.
   */
  pipeline?: string
  /** Deal value in `currency` units (e.g. `1500` or `1500.5`), not cents. */
  amount?: number
  /** ISO 4217 currency code (e.g. `'USD'`); omitted = the CRM account's currency. */
  currency?: string
  /** Expected close date (ISO 8601, e.g. `'2026-12-31'` or a full timestamp). */
  closeDate?: string
  /**
   * Ids of the contacts associated with the deal. On read, every associated
   * contact (empty array when there are none). On `updateDeal()`, the
   * COMPLETE new set: associations not in the list are removed; omit the
   * field to leave associations unchanged.
   */
  contactIds?: string[]
  /** Ids of the associated companies — same read and update rules as `contactIds`. */
  companyIds?: string[]
  /** Custom properties without a typed field above, keyed by internal property name. */
  properties?: CrmProperties
  /** When the CRM created the record (ISO 8601). */
  createdAt?: string
  /** When the CRM last modified the record (ISO 8601). */
  updatedAt?: string
}

/**
 * The fields `createDeal()` writes (and, partially, `updateDeal()`).
 */
export type CrmDealInput = Omit<CrmDeal, 'id' | 'createdAt' | 'updatedAt'>

/**
 * One page of a CRM list.
 */
export interface CrmListResult<T> {
  /** The records on this page. */
  items: T[]
  /**
   * Opaque cursor for the next page — pass it back unchanged as `cursor`.
   * Absent on the last page; never build or parse one yourself.
   */
  nextCursor?: string
}

/**
 * Paging parameters for a CRM list.
 */
export interface CrmListParams {
  /** Page size. Providers clamp it to their maximum (HubSpot: 100). */
  limit?: number
  /** The `nextCursor` of the previous page; omit for the first page. */
  cursor?: string
}

/**
 * Paging and filter parameters for listing deals.
 */
export interface CrmListDealsParams extends CrmListParams {
  /** Only deals in this stage (the stage's internal id, as in `CrmDeal.stage`). */
  stage?: string
}

/**
 * CRM provider interface. Each bond (HubSpot, …) implements it against its
 * vendor's API.
 *
 * Every method throws only when the CRM gave no answer (provider not
 * configured, unreachable, rate limited, or rejected the request). A record
 * that does not exist is `null` from the getters and a no-op for
 * `deleteContact()` — never an error.
 */
export interface CrmProvider {
  /**
   * Creates the contact, or updates the existing contact with the same email.
   * Writes only the fields present in `input`; absent fields keep their
   * stored value. Safe to call repeatedly with the same email.
   *
   * @throws {Error} When `input.email` is missing or empty, or the CRM rejected the write.
   */
  upsertContact(input: CrmContactInput): Promise<CrmContact>

  /**
   * Reads a contact by its CRM id.
   *
   * @returns The contact, or `null` when no contact has that id.
   */
  getContact(id: string): Promise<CrmContact | null>

  /**
   * Reads a contact by its primary email (case-insensitive). Sees a contact
   * the moment `upsertContact()` returns — no indexing delay.
   *
   * @returns The contact, or `null` when none has that email.
   */
  findContactByEmail(email: string): Promise<CrmContact | null>

  /**
   * Deletes a contact by its CRM id. Resolves when the contact is gone,
   * including when it never existed.
   */
  deleteContact(id: string): Promise<void>

  /**
   * Lists contacts one page at a time. Follow `nextCursor` until it is absent.
   */
  listContacts(params?: CrmListParams): Promise<CrmListResult<CrmContact>>

  /**
   * Creates a deal, associated with `contactIds` / `companyIds` when given.
   */
  createDeal(input: CrmDealInput): Promise<CrmDeal>

  /**
   * Updates a deal. Writes only the fields present in `patch`; `contactIds` /
   * `companyIds`, when present, REPLACE the deal's associations.
   *
   * @throws {Error} When no deal has that id, or the CRM rejected the write.
   */
  updateDeal(id: string, patch: Partial<CrmDealInput>): Promise<CrmDeal>

  /**
   * Reads a deal by its CRM id, including its associated contact and company ids.
   *
   * @returns The deal, or `null` when no deal has that id.
   */
  getDeal(id: string): Promise<CrmDeal | null>

  /**
   * Lists deals one page at a time, optionally only those in one stage.
   * Follow `nextCursor` until it is absent.
   */
  listDeals(params?: CrmListDealsParams): Promise<CrmListResult<CrmDeal>>
}
