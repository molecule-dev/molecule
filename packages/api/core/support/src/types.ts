/**
 * Type definitions for the customer support core interface.
 *
 * @module
 */

/**
 * A person in the support tool: a signed-up user, or a lead (a visitor who
 * gave contact details but has no account).
 */
export interface SupportContact {
  /**
   * The support tool's own contact id (Intercom: a 24-character hex string
   * such as `'5ba682d23d7cf92bef87bfd4'`). Assigned by the provider — store it
   * next to your user to read the contact or open conversations later. Never
   * pass your own user id or an email here.
   */
  id: string
  /**
   * YOUR application's id for this person (Intercom's `external_id`). The
   * preferred key `upsertContact()` matches an existing contact on.
   */
  externalId?: string
  /** Email address; the key `upsertContact()` matches on when `externalId` is absent. */
  email?: string
  /** Full display name. */
  name?: string
  /** Phone number, as entered (E.164 such as `'+14155550100'` is the safest format). */
  phone?: string
  /**
   * `'user'` for someone with an account in your app, `'lead'` for a prospect
   * without one. Providers create a `'user'` when it is omitted.
   */
  role?: 'user' | 'lead'
  /**
   * Custom attributes keyed by the provider's attribute name. Most providers
   * (Intercom included) reject an attribute that was not defined in their
   * settings first.
   */
  customAttributes?: Record<string, unknown>
}

/**
 * The fields `upsertContact()` writes. At least one of `externalId` or
 * `email` is REQUIRED at runtime: it is the key an existing contact is
 * matched on, so providers reject input without one instead of creating a
 * duplicate on every call.
 */
export type UpsertSupportContactInput = Omit<SupportContact, 'id'>

/**
 * A conversation's state: `'open'` (waiting on the team), `'closed'`
 * (resolved), or `'snoozed'` (parked until a set time or a new reply).
 */
export type SupportConversationStatus = 'open' | 'closed' | 'snoozed'

/**
 * One customer-visible message in a conversation.
 */
export interface SupportMessage {
  /** The provider's id for the message (Intercom: the conversation part id). */
  id: string
  /**
   * Who wrote it: `'user'` (the contact, user or lead), `'admin'` (a
   * teammate), or `'bot'` (an automated assistant).
   */
  authorType: 'user' | 'admin' | 'bot'
  /** The author's provider id (a contact id for `'user'`, an admin id for `'admin'`). */
  authorId?: string
  /**
   * The message as PLAIN TEXT. Render it as text, never as HTML — it is the
   * contact's own words.
   */
  body: string
  /** When the message was sent (ISO 8601). */
  createdAt?: string
}

/**
 * A support conversation (a ticket thread) between a contact and the team.
 */
export interface SupportConversation {
  /** The provider's conversation id (Intercom: a numeric string). */
  id: string
  /** The conversation's title, when it has one. */
  subject?: string
  /** Current state. */
  status: SupportConversationStatus
  /** The id of the contact the conversation is with. */
  contactId?: string
  /** The id of the teammate (admin) it is assigned to; absent when unassigned. */
  assigneeId?: string
  /**
   * The customer-visible messages, oldest first. Internal notes are never
   * included, so the list is safe to show to the contact.
   */
  messages?: SupportMessage[]
  /** When the conversation started (ISO 8601). */
  createdAt?: string
  /** When it last changed (ISO 8601). */
  updatedAt?: string
}

/**
 * Parameters for `createConversation()`.
 */
export interface CreateSupportConversationParams {
  /** The provider id of the contact starting the conversation (`SupportContact.id`). */
  contactId: string
  /** The contact's first message, as plain text. Must not be empty. */
  body: string
  /** An optional title for the conversation. */
  subject?: string
}

/**
 * Parameters for `replyToConversation()`.
 */
export interface ReplyToSupportConversationParams {
  /** The reply, as plain text. Must not be empty. */
  body: string
  /**
   * `'user'` to reply as the contact, `'admin'` to reply as a teammate.
   */
  authorType: 'user' | 'admin'
  /**
   * The author's provider id: an admin id for `'admin'`, a contact id for
   * `'user'`. Each provider documents its default when omitted.
   */
  authorId?: string
  /**
   * `true` to add an INTERNAL note the contact never sees instead of a
   * visible reply. Only admins can write notes.
   */
  note?: boolean
}

/**
 * Customer support provider interface. Each bond (Intercom, …) implements it
 * against its vendor's API.
 *
 * Every method throws only when the provider gave no answer (not
 * configured, unreachable, rate limited, or rejected the request). A record
 * that does not exist is `null` from the getters — never an error.
 */
export interface SupportProvider {
  /** The provider's name (e.g. `'intercom'`), for logs and diagnostics. */
  readonly name: string

  /**
   * Creates the contact, or updates the existing contact with the same
   * `externalId` (or, without one, the same `email`). Writes only the fields
   * present in `input`. Safe to call repeatedly.
   *
   * @throws {TypeError} When `input` has neither `externalId` nor `email`.
   * @throws {Error} When the provider rejected the write.
   */
  upsertContact(input: UpsertSupportContactInput): Promise<SupportContact>

  /**
   * Reads a contact by its provider id.
   *
   * @returns The contact, or `null` when no contact has that id.
   */
  getContact(id: string): Promise<SupportContact | null>

  /**
   * Starts a conversation on behalf of a contact, with their first message.
   *
   * @returns The new conversation, including its first message.
   * @throws {Error} When the contact does not exist or the provider rejected the write.
   */
  createConversation(params: CreateSupportConversationParams): Promise<SupportConversation>

  /**
   * Reads a conversation and its customer-visible messages.
   *
   * @returns The conversation, or `null` when no conversation has that id.
   */
  getConversation(id: string): Promise<SupportConversation | null>

  /**
   * Adds a reply (or, with `note: true`, an internal note) to a conversation.
   *
   * @returns The conversation after the reply.
   * @throws {Error} When no conversation has that id or the provider rejected the write.
   */
  replyToConversation(
    id: string,
    params: ReplyToSupportConversationParams,
  ): Promise<SupportConversation>

  /**
   * Closes a conversation as the given admin (each provider documents its
   * default when `adminId` is omitted).
   *
   * @returns The conversation after closing it.
   * @throws {Error} When no conversation has that id or the provider rejected the write.
   */
  closeConversation(id: string, adminId?: string): Promise<SupportConversation>
}
