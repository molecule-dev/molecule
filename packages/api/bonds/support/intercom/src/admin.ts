/**
 * The default admin that admin replies and closes act as when the caller
 * names none: the configured `adminId`, else the admin that owns the access
 * token (`GET /me`), looked up once per token.
 *
 * @module
 */

import { intercomRequest, invalidResponse, isRecord, resolveBaseUrl } from './client.js'
import { idOf } from './mapping.js'

/**
 * Reads the admin that owns the access token.
 * @param operation - The provider operation that needs it.
 * @returns The admin id.
 * @throws {IntercomApiError} When Intercom could not answer or the body is not an admin.
 */
const lookupTokenAdmin = async (operation: string): Promise<string> => {
  const response = await intercomRequest({ operation, method: 'GET', path: '/me' })
  const id = isRecord(response.body) ? idOf(response.body.id) : undefined
  if (!id) throw invalidResponse(operation, response, 'an admin')
  return id
}

/**
 * Builds the default-admin resolver for one provider instance.
 * @param configuredAdminId - The validated `adminId` option, if any.
 * @returns A resolver that returns the configured admin, or the token's admin
 *   (cached per base URL and token; a failed lookup is retried next call).
 */
export const createDefaultAdminResolver = (
  configuredAdminId: string | undefined,
): ((operation: string) => Promise<string>) => {
  let cache: { key: string; id: Promise<string> } | undefined
  return (operation) => {
    if (configuredAdminId !== undefined) return Promise.resolve(configuredAdminId)
    const key = `${resolveBaseUrl()}\n${process.env.INTERCOM_ACCESS_TOKEN ?? ''}`
    if (cache?.key === key) return cache.id
    const id = lookupTokenAdmin(operation).catch((error: unknown) => {
      if (cache?.id === id) cache = undefined
      throw error
    })
    cache = { key, id }
    return id
  }
}
