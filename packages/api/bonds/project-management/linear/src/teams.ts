/**
 * Teams and projects: read in full (or up to a limit) by following Linear's
 * cursors.
 *
 * @module
 */

import type { PmProject, PmTeam } from '@molecule/api-project-management'

import { invalidResponse, linearRequest } from './client.js'
import { LINEAR_MAX_PAGE_SIZE, LIST_PROJECTS, LIST_TEAMS } from './documents.js'
import { readPage, toProject, toTeam } from './mapping.js'
import { toProjectLimit } from './validation.js'

/**
 * Collects nodes from a connection page by page until it ends or `limit`
 * nodes are read. A cursor that repeats is an invalid response, so a
 * misbehaving server cannot loop this forever.
 * @param operation - The provider operation.
 * @param query - The static document (variables `$first`, `$after`).
 * @param field - The connection field.
 * @param limit - The most nodes to collect (`Infinity` for all).
 * @returns The collected nodes.
 * @throws {LinearApiError} When a request fails or a page is malformed.
 */
const collect = async (
  operation: string,
  query: string,
  field: string,
  limit: number,
): Promise<unknown[]> => {
  const nodes: unknown[] = []
  const seen = new Set<string>()
  let after: string | undefined
  while (nodes.length < limit) {
    const first = Math.min(LINEAR_MAX_PAGE_SIZE, limit - nodes.length)
    const data = await linearRequest({ operation, query, variables: { first, after } })
    const page = readPage(operation, data, field)
    nodes.push(...page.nodes.slice(0, limit - nodes.length))
    if (!page.nextCursor) break
    if (seen.has(page.nextCursor)) {
      throw invalidResponse(operation, `a new cursor on each page of ${field}`, data)
    }
    seen.add(page.nextCursor)
    after = page.nextCursor
  }
  return nodes
}

/**
 * Lists every team the key can access.
 * @returns All accessible teams.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export const listTeams = async (): Promise<PmTeam[]> => {
  const operation = 'listTeams'
  const nodes = await collect(operation, LIST_TEAMS, 'teams', Number.POSITIVE_INFINITY)
  return nodes.map((node) => toTeam(operation, node))
}

/**
 * Lists the key's accessible, unarchived projects, newest first — all of
 * them, or the first `limit`.
 * @param options - `limit`: the most projects to return.
 * @returns The projects.
 * @throws {TypeError} When an option is unknown or has the wrong form.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export const listProjects = async (options?: { limit?: number }): Promise<PmProject[]> => {
  const operation = 'listProjects'
  const limit = toProjectLimit(options)
  const nodes = await collect(operation, LIST_PROJECTS, 'projects', limit)
  return nodes.map((node) => toProject(operation, node))
}
