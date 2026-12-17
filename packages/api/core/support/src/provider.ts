/**
 * Support bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-support-intercom`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and calls the
 * convenience functions (or `requireProvider()` directly).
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

import type {
  CreateSupportConversationParams,
  ReplyToSupportConversationParams,
  SupportContact,
  SupportConversation,
  SupportProvider,
  UpsertSupportContactInput,
} from './types.js'

/** The bond category support providers are registered under. */
export const BOND_TYPE = 'support'
expectBond(BOND_TYPE)

/**
 * Registers a support provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The support provider implementation to bond.
 */
export const setProvider = (provider: SupportProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded support provider, or `undefined` when none is bonded.
 * Use `requireProvider()` on paths that must reach the support tool.
 *
 * @returns The bonded support provider, or `undefined`.
 */
export const getProvider = (): SupportProvider | undefined => {
  return bondGet<SupportProvider>(BOND_TYPE)
}

/**
 * Checks whether a support provider is currently bonded.
 *
 * @returns `true` if a support provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded support provider, throwing if none is bonded.
 *
 * @returns The bonded support provider.
 * @throws {Error} If no support provider has been bonded.
 */
export const requireProvider = (): SupportProvider => {
  return bondRequire<SupportProvider>(BOND_TYPE)
}

/**
 * Creates the contact, or updates the existing one with the same
 * `externalId` (or, without one, the same `email`), through the bonded
 * provider.
 *
 * @param input - The contact fields to write; `externalId` or `email` is required.
 * @returns The contact as stored by the provider.
 * @throws {Error} If no support provider has been bonded, the input has no
 *   key, or the provider rejected the write.
 */
export const upsertContact = async (input: UpsertSupportContactInput): Promise<SupportContact> => {
  return requireProvider().upsertContact(input)
}

/**
 * Reads a contact by its provider id through the bonded provider.
 *
 * @param id - The contact's provider id (`SupportContact.id`).
 * @returns The contact, or `null` when no contact has that id.
 * @throws {Error} If no support provider has been bonded or the provider could not answer.
 */
export const getContact = async (id: string): Promise<SupportContact | null> => {
  return requireProvider().getContact(id)
}

/**
 * Starts a conversation on behalf of a contact through the bonded provider.
 *
 * @param params - The contact id, the first message and an optional subject.
 * @returns The new conversation.
 * @throws {Error} If no support provider has been bonded or the provider rejected the write.
 */
export const createConversation = async (
  params: CreateSupportConversationParams,
): Promise<SupportConversation> => {
  return requireProvider().createConversation(params)
}

/**
 * Reads a conversation and its customer-visible messages through the bonded
 * provider.
 *
 * @param id - The conversation's provider id.
 * @returns The conversation, or `null` when no conversation has that id.
 * @throws {Error} If no support provider has been bonded or the provider could not answer.
 */
export const getConversation = async (id: string): Promise<SupportConversation | null> => {
  return requireProvider().getConversation(id)
}

/**
 * Replies to a conversation (or adds an internal note) through the bonded
 * provider.
 *
 * @param id - The conversation's provider id.
 * @param params - The reply body, its author, and whether it is an internal note.
 * @returns The conversation after the reply.
 * @throws {Error} If no support provider has been bonded, no conversation
 *   has that id, or the provider rejected the write.
 */
export const replyToConversation = async (
  id: string,
  params: ReplyToSupportConversationParams,
): Promise<SupportConversation> => {
  return requireProvider().replyToConversation(id, params)
}

/**
 * Closes a conversation through the bonded provider.
 *
 * @param id - The conversation's provider id.
 * @param adminId - The admin closing it; the provider's default when omitted.
 * @returns The conversation after closing it.
 * @throws {Error} If no support provider has been bonded, no conversation
 *   has that id, or the provider rejected the write.
 */
export const closeConversation = async (
  id: string,
  adminId?: string,
): Promise<SupportConversation> => {
  return requireProvider().closeConversation(id, adminId)
}
