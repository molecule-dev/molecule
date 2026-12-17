/**
 * Zendesk contact operations (Zendesk users): upsert by external id or
 * email, and get by id.
 *
 * @module
 */

import type { SupportContact, UpsertSupportContactInput } from '@molecule/api-support'

import {
  httpError,
  invalidResponse,
  isRecord,
  zendeskRequest,
  type ZendeskResponse,
} from './client.js'
import { requireId, toContact } from './mapping.js'

/**
 * Reads an optional string field of the upsert input.
 * @param input - The caller's input.
 * @param key - The field.
 * @returns The trimmed value, or `undefined` when absent.
 * @throws {TypeError} When the field is present but not a non-empty string.
 */
const optionalText = (input: Record<string, unknown>, key: string): string | undefined => {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`upsertContact ${key} must be a non-empty string when present`)
  }
  return value.trim()
}

/**
 * Validates the upsert input and builds Zendesk's user body.
 * @param input - The caller's input.
 * @returns The user body to write and the name to create the user with when
 *   the input has none.
 * @throws {TypeError} When the input has no key or a field has the wrong type.
 */
const userWrite = (
  input: UpsertSupportContactInput,
): { user: Record<string, unknown>; fallbackName: string | undefined } => {
  if (!isRecord(input)) throw new TypeError('upsertContact input must be an object')
  const externalId = optionalText(input, 'externalId')
  const email = optionalText(input, 'email')
  const name = optionalText(input, 'name')
  const phone = optionalText(input, 'phone')
  if (input.role !== undefined && input.role !== 'user' && input.role !== 'lead') {
    throw new TypeError("upsertContact role must be 'user' or 'lead'")
  }
  if (input.customAttributes !== undefined && !isRecord(input.customAttributes)) {
    throw new TypeError('upsertContact customAttributes must be an object')
  }
  if (externalId === undefined && email === undefined) {
    throw new TypeError(
      'upsertContact needs externalId (your user id) or email to match an existing contact — ' +
        'without one, every call would create a duplicate',
    )
  }
  // `role` is never written: Zendesk creates end users by default, and
  // sending it could demote an agent who shares the email.
  const user: Record<string, unknown> = {}
  if (externalId !== undefined) user.external_id = externalId
  if (email !== undefined) user.email = email
  if (name !== undefined) user.name = name
  if (phone !== undefined) user.phone = phone
  if (input.customAttributes !== undefined) user.user_fields = input.customAttributes
  return { user, fallbackName: name === undefined ? (email ?? externalId) : undefined }
}

/**
 * Whether a 422 is Zendesk refusing to CREATE a user without a name (an
 * update of an existing user never needs one).
 * @param response - The 422 response.
 * @returns `true` when the validation details name the `name` field.
 */
const isMissingName = (response: ZendeskResponse): boolean => {
  const details = isRecord(response.body) ? response.body.details : undefined
  return isRecord(details) && details.name !== undefined
}

/**
 * Maps a user response, throwing when the body is not a user.
 * @param operation - The provider operation.
 * @param response - The response.
 * @returns The contact.
 * @throws {ZendeskApiError} When the body is not a user.
 */
const contactFrom = (operation: string, response: ZendeskResponse): SupportContact => {
  const contact = toContact(isRecord(response.body) ? response.body.user : undefined)
  if (!contact) throw invalidResponse(operation, response, 'a user')
  return contact
}

/**
 * Calls `POST /users/create_or_update.json`.
 * @param user - The user body.
 * @param accept - Non-2xx statuses to hand back instead of throwing.
 * @returns The response.
 */
const createOrUpdate = (
  user: Record<string, unknown>,
  accept: readonly number[] = [],
): Promise<ZendeskResponse> =>
  zendeskRequest({
    operation: 'upsertContact',
    method: 'POST',
    path: '/users/create_or_update.json',
    body: { user },
    accept,
  })

/**
 * Creates the contact, or updates the existing Zendesk user with the same
 * `externalId` or email, in one call (`POST /users/create_or_update.json`).
 *
 * Zendesk requires a name to CREATE a user: when the input has none and no
 * user matched, the user is created once more with the email (else the
 * external id) as its name. An existing user's name is never replaced.
 *
 * @param input - The contact fields; `externalId` or `email` is required.
 * @returns The contact as stored in Zendesk.
 * @throws {TypeError} When the input has no key or a field has the wrong type.
 * @throws {ZendeskApiError} When Zendesk rejects the write.
 */
export const upsertContact = async (input: UpsertSupportContactInput): Promise<SupportContact> => {
  const { user, fallbackName } = userWrite(input)
  if (fallbackName === undefined) return contactFrom('upsertContact', await createOrUpdate(user))

  const response = await createOrUpdate(user, [422])
  if (response.status !== 422) return contactFrom('upsertContact', response)
  if (!isMissingName(response)) throw httpError('upsertContact', response)
  return contactFrom('upsertContact', await createOrUpdate({ ...user, name: fallbackName }))
}

/**
 * Reads a contact by its Zendesk user id.
 *
 * @param id - The user id.
 * @returns The contact, or `null` when Zendesk has no user with that id or
 *   the user was deleted.
 * @throws {TypeError} When `id` is not a Zendesk id.
 * @throws {ZendeskApiError} When Zendesk could not answer.
 */
export const getContact = async (id: string): Promise<SupportContact | null> => {
  const userId = requireId(id, 'getContact id')
  const response = await zendeskRequest({
    operation: 'getContact',
    method: 'GET',
    path: `/users/${encodeURIComponent(userId)}.json`,
    accept: [404],
  })
  if (response.status === 404) return null
  const user = isRecord(response.body) ? response.body.user : undefined
  if (isRecord(user) && user.active === false) return null
  return contactFrom('getContact', response)
}
