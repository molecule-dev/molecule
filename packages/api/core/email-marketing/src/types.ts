/**
 * Types for the email-marketing core interface.
 *
 * @module
 */

/**
 * A contact's marketing-email status in an audience or list.
 *
 * - `'subscribed'` — receives marketing email.
 * - `'unsubscribed'` — opted out (or never opted in); receives none.
 * - `'pending'` — double opt-in: the provider sent a confirmation email that
 *   the contact has not confirmed yet; receives none until they do.
 * - `'cleaned'` — the provider stopped sending because the address bounced
 *   or was reported invalid.
 */
export type MarketingContactStatus = 'subscribed' | 'unsubscribed' | 'pending' | 'cleaned'

/**
 * A contact in the email-marketing provider, keyed by email.
 *
 * On write (`upsertContact()`), only the fields present are written: an absent
 * field keeps the provider's value. On read, every field the provider stores
 * is filled in.
 */
export interface MarketingContact {
  /**
   * The provider's id for the contact. Set by the provider on read and
   * ignored on write — contacts are always addressed by `email`.
   */
  id?: string
  /** The contact's email address — the key. Trimmed and matched case-insensitively. */
  email: string
  /** First name. */
  firstName?: string
  /** Last name. */
  lastName?: string
  /**
   * Marketing status. On write, omit it to create a new contact as
   * `'subscribed'` and keep an existing contact's status unchanged.
   */
  status?: MarketingContactStatus
  /**
   * Tags (segment labels). On write they are ADDED — existing tags are never
   * removed by `upsertContact()`; use `removeTags()`. On read, every tag.
   */
  tags?: string[]
  /**
   * Provider fields by the provider's own key (Mailchimp merge tags such as
   * `PLAN`, Loops contact property names such as `planName`). Keys that are
   * `undefined` are skipped on write.
   */
  properties?: Record<string, unknown>
}

/**
 * Something a contact did, sent to the provider to trigger automations
 * (welcome sequences, abandoned-checkout emails, …).
 */
export interface MarketingEvent {
  /** The email of an EXISTING contact; the event is rejected for an unknown email. */
  email: string
  /** The event name the provider's automations listen for (e.g. `'trial_started'`). */
  eventName: string
  /** Event data the automation's emails can use. Primitive values only. */
  properties?: Record<string, unknown>
  /**
   * A unique id for this event (e.g. a UUID). A provider that supports it
   * drops a repeat with the same key, so retrying a failed send never sends
   * twice; each bond documents whether it does.
   */
  idempotencyKey?: string
}

/**
 * The interface every email-marketing bond implements.
 *
 * `listId` selects the audience / mailing list; omit it to use the bond's
 * default (each bond documents what that is).
 */
export interface EmailMarketingProvider {
  /** The provider's name (e.g. `'mailchimp'`, `'loops'`). */
  readonly name: string

  /**
   * Creates the contact, or updates the existing contact with the same email.
   * Writes only the fields present; `tags` are added, never removed.
   *
   * @param contact - The contact to write; `email` is required.
   * @param listId - The audience / list; defaults to the bond's default.
   * @returns The contact as stored by the provider.
   */
  upsertContact(contact: MarketingContact, listId?: string): Promise<MarketingContact>

  /**
   * Reads a contact by email.
   *
   * @param email - The contact's email (case-insensitive).
   * @param listId - The audience / list; defaults to the bond's default.
   * @returns The contact, or `null` when none has that email.
   */
  getContact(email: string, listId?: string): Promise<MarketingContact | null>

  /**
   * Stops marketing email to a contact. Resolves without creating anything
   * when no contact has that email.
   *
   * @param email - The contact's email (case-insensitive).
   * @param listId - The audience / list; defaults to the bond's default.
   */
  unsubscribeContact(email: string, listId?: string): Promise<void>

  /**
   * Removes a contact. Resolves when the contact is gone, even if it never
   * existed.
   *
   * @param email - The contact's email (case-insensitive).
   * @param listId - The audience / list; defaults to the bond's default.
   */
  deleteContact(email: string, listId?: string): Promise<void>

  /**
   * Adds tags to an existing contact (tags it already has are kept).
   *
   * @param email - The contact's email (case-insensitive).
   * @param tags - The tags to add.
   * @param listId - The audience / list; defaults to the bond's default.
   * @throws {MarketingContactNotFoundError} When no contact has that email.
   */
  addTags(email: string, tags: readonly string[], listId?: string): Promise<void>

  /**
   * Removes tags from a contact. Resolves when no contact has that email.
   *
   * @param email - The contact's email (case-insensitive).
   * @param tags - The tags to remove.
   * @param listId - The audience / list; defaults to the bond's default.
   */
  removeTags(email: string, tags: readonly string[], listId?: string): Promise<void>

  /**
   * Records an event for an existing contact. Optional: check
   * `provider.sendEvent` before calling it directly.
   *
   * @param event - The contact's email, the event name and its data.
   * @throws {MarketingContactNotFoundError} When no contact has that email.
   */
  sendEvent?(event: MarketingEvent): Promise<void>
}
