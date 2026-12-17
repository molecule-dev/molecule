/**
 * The default agent a close assigns an unassigned ticket to when the caller
 * names none: the configured `adminId`, else the user the credentials belong
 * to (`GET /users/me.json`), looked up once per base URL and credentials.
 *
 * @module
 */

import {
  invalidResponse,
  isRecord,
  resolveAuthorization,
  resolveBaseUrl,
  zendeskRequest,
} from './client.js'
import { idOf } from './mapping.js'

/** Resolves the agent a write acts as when the caller names none. */
export type DefaultAgentResolver = (operation: string) => Promise<string>

/**
 * Reads the agent the credentials belong to.
 * @param operation - The provider operation that needs it.
 * @returns The agent's user id.
 * @throws {ZendeskApiError} When Zendesk could not answer, or the credentials are not an agent's.
 */
const lookupCredentialAgent = async (operation: string): Promise<string> => {
  const response = await zendeskRequest({ operation, method: 'GET', path: '/users/me.json' })
  const user = isRecord(response.body) ? response.body.user : undefined
  const id = isRecord(user) ? idOf(user.id) : undefined
  const role = isRecord(user) ? user.role : undefined
  if (!id || id === '-1' || (role !== 'agent' && role !== 'admin')) {
    throw invalidResponse(operation, response, 'an agent or admin user')
  }
  return id
}

/**
 * Builds the default-agent resolver for one provider instance.
 * @param configuredAgentId - The validated `adminId` option, if any.
 * @returns A resolver that returns the configured agent, or the credentials'
 *   agent (cached per base URL and credentials; a failed lookup is retried next call).
 */
export const createDefaultAgentResolver = (
  configuredAgentId: string | undefined,
): DefaultAgentResolver => {
  let cache: { key: string; id: Promise<string> } | undefined
  return async (operation) => {
    if (configuredAgentId !== undefined) return configuredAgentId
    const key = `${resolveBaseUrl()}\n${resolveAuthorization()}`
    if (cache?.key === key) return cache.id
    const id = lookupCredentialAgent(operation).catch((error: unknown) => {
      if (cache?.id === id) cache = undefined
      throw error
    })
    cache = { key, id }
    return id
  }
}
