/**
 * Email-marketing bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-email-marketing-mailchimp`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions below.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type { EmailMarketingProvider, MarketingContact, MarketingEvent } from './types.js'

/** The bond category email-marketing providers are registered under. */
export const BOND_TYPE = 'email-marketing'
expectBond(BOND_TYPE)

/**
 * Registers an email-marketing provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The email-marketing provider implementation to bond.
 */
export const setProvider = (provider: EmailMarketingProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded email-marketing provider, or `undefined` when none is
 * bonded. Use `requireProvider()` on paths that must reach the provider.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): EmailMarketingProvider | undefined => {
  return bondGet<EmailMarketingProvider>(BOND_TYPE)
}

/**
 * Checks whether an email-marketing provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded email-marketing provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no email-marketing provider has been bonded.
 */
export const requireProvider = (): EmailMarketingProvider => {
  return bondRequire<EmailMarketingProvider>(BOND_TYPE)
}

/**
 * Creates the contact, or updates the existing contact with the same email,
 * through the bonded provider. Writes only the fields present; `tags` are
 * added, never removed.
 *
 * @param contact - The contact to write; `email` is required.
 * @param listId - The audience / list; omit for the bond's default.
 * @returns The contact as stored by the provider.
 * @throws {Error} If no provider is bonded, the input is invalid, or the
 *   provider rejected the write.
 */
export const upsertContact = async (
  contact: MarketingContact,
  listId?: string,
): Promise<MarketingContact> => {
  return requireProvider().upsertContact(contact, listId)
}

/**
 * Reads a contact by email (case-insensitive) through the bonded provider.
 *
 * @param email - The contact's email.
 * @param listId - The audience / list; omit for the bond's default.
 * @returns The contact, or `null` when none has that email.
 * @throws {Error} If no provider is bonded or the provider could not answer.
 */
export const getContact = async (
  email: string,
  listId?: string,
): Promise<MarketingContact | null> => {
  return requireProvider().getContact(email, listId)
}

/**
 * Stops marketing email to a contact through the bonded provider. Resolves
 * without creating anything when no contact has that email.
 *
 * @param email - The contact's email.
 * @param listId - The audience / list; omit for the bond's default.
 * @throws {Error} If no provider is bonded or the provider could not answer.
 */
export const unsubscribeContact = async (email: string, listId?: string): Promise<void> => {
  return requireProvider().unsubscribeContact(email, listId)
}

/**
 * Removes a contact through the bonded provider. Resolves when the contact
 * is gone, even if it never existed.
 *
 * @param email - The contact's email.
 * @param listId - The audience / list; omit for the bond's default.
 * @throws {Error} If no provider is bonded or the provider could not answer.
 */
export const deleteContact = async (email: string, listId?: string): Promise<void> => {
  return requireProvider().deleteContact(email, listId)
}

/**
 * Adds tags to an existing contact through the bonded provider.
 *
 * @param email - The contact's email.
 * @param tags - The tags to add.
 * @param listId - The audience / list; omit for the bond's default.
 * @throws {MarketingContactNotFoundError} When no contact has that email.
 * @throws {Error} If no provider is bonded or the provider could not answer.
 */
export const addTags = async (
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  return requireProvider().addTags(email, tags, listId)
}

/**
 * Removes tags from a contact through the bonded provider. Resolves when no
 * contact has that email.
 *
 * @param email - The contact's email.
 * @param tags - The tags to remove.
 * @param listId - The audience / list; omit for the bond's default.
 * @throws {Error} If no provider is bonded or the provider could not answer.
 */
export const removeTags = async (
  email: string,
  tags: readonly string[],
  listId?: string,
): Promise<void> => {
  return requireProvider().removeTags(email, tags, listId)
}

/**
 * Records an event for an existing contact through the bonded provider, to
 * trigger its automations.
 *
 * @param event - The contact's email, the event name and its data.
 * @throws {MarketingContactNotFoundError} When no contact has that email.
 * @throws {Error} If no provider is bonded, the bonded provider has no
 *   events, or the provider could not answer.
 */
export const sendEvent = async (event: MarketingEvent): Promise<void> => {
  const provider = requireProvider()
  if (typeof provider.sendEvent !== 'function') {
    throw new Error(
      `The bonded email-marketing provider '${provider.name}' does not support events. ` +
        'Guard optional event calls with `if (requireProvider().sendEvent)`, or bond a ' +
        'provider that has them (Mailchimp, Loops).',
    )
  }
  return provider.sendEvent(event)
}
