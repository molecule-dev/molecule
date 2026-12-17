/**
 * Maps Linear's GraphQL nodes to the `@molecule/api-project-management`
 * types. A node missing a field the query selected is an invalid response,
 * never a partially filled record.
 *
 * @module
 */

import type { PmIssue, PmProject, PmTeam } from '@molecule/api-project-management'

import { invalidResponse, isRecord } from './client.js'

/** One page of a Linear connection. */
export interface LinearPage {
  /** The page's nodes. */
  nodes: unknown[]
  /** The cursor of the next page; absent on the last page. */
  nextCursor?: string
}

/**
 * Reads a required non-empty string field.
 * @param node - The node.
 * @param key - The field.
 * @returns The string, or `undefined` when absent or not a non-empty string.
 */
const requiredString = (node: Record<string, unknown>, key: string): string | undefined => {
  const value = node[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads the `id` of a nested `{ id }` object, which Linear returns as `null`
 * when the relation is unset.
 * @param node - The node.
 * @param key - The relation field.
 * @returns The id, or `undefined` when unset.
 */
const relationId = (node: Record<string, unknown>, key: string): string | undefined => {
  const relation = node[key]
  return isRecord(relation) && typeof relation.id === 'string' ? relation.id : undefined
}

/**
 * Reads one page of a connection field from a query result.
 * @param operation - The provider operation, for errors.
 * @param data - The query's `data`.
 * @param field - The connection field (e.g. `'issues'`).
 * @returns The page's nodes and next cursor.
 * @throws {LinearApiError} When the connection is malformed.
 */
export const readPage = (
  operation: string,
  data: Record<string, unknown>,
  field: string,
): LinearPage => {
  const connection = data[field]
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo)) {
    throw invalidResponse(operation, `a connection at ${field}`, data)
  }
  const { hasNextPage, endCursor } = connection.pageInfo
  if (hasNextPage === true) {
    if (typeof endCursor !== 'string' || endCursor === '') {
      throw invalidResponse(operation, `a page of ${field} with a next-page cursor`, data)
    }
    return { nodes: connection.nodes, nextCursor: endCursor }
  }
  return { nodes: connection.nodes }
}

/**
 * Maps a Linear team.
 * @param operation - The provider operation, for errors.
 * @param node - The team node.
 * @returns The team.
 * @throws {LinearApiError} When a field is missing.
 */
export const toTeam = (operation: string, node: unknown): PmTeam => {
  if (isRecord(node)) {
    const id = requiredString(node, 'id')
    const key = requiredString(node, 'key')
    const name = requiredString(node, 'name')
    if (id && key && name) return { id, key, name }
  }
  throw invalidResponse(operation, 'a team with id, key and name', node)
}

/**
 * Maps a Linear project. `state` is the project's current status name.
 * @param operation - The provider operation, for errors.
 * @param node - The project node.
 * @returns The project.
 * @throws {LinearApiError} When a field is missing.
 */
export const toProject = (operation: string, node: unknown): PmProject => {
  if (isRecord(node)) {
    const id = requiredString(node, 'id')
    const name = requiredString(node, 'name')
    if (id && name) {
      const project: PmProject = { id, name }
      const description = requiredString(node, 'description')
      const state = isRecord(node.status) ? requiredString(node.status, 'name') : undefined
      const url = requiredString(node, 'url')
      if (description) project.description = description
      if (state) project.state = state
      if (url) project.url = url
      return project
    }
  }
  throw invalidResponse(operation, 'a project with id and name', node)
}

/**
 * Maps a Linear issue. `labels` is always present (empty when none) and holds
 * label names; `state` / `stateId` are the workflow state's name and id.
 * @param operation - The provider operation, for errors.
 * @param node - The issue node.
 * @returns The issue.
 * @throws {LinearApiError} When a field is missing.
 */
export const toIssue = (operation: string, node: unknown): PmIssue => {
  if (!isRecord(node)) throw invalidResponse(operation, 'an issue', node)
  const id = requiredString(node, 'id')
  const identifier = requiredString(node, 'identifier')
  const title = node.title
  if (!id || !identifier || typeof title !== 'string') {
    throw invalidResponse(operation, 'an issue with id, identifier and title', node)
  }

  const issue: PmIssue = { id, identifier, title }
  if (typeof node.description === 'string') issue.description = node.description
  if (typeof node.priority === 'number' && Number.isFinite(node.priority)) {
    issue.priority = node.priority
  }
  if (isRecord(node.state)) {
    const stateName = requiredString(node.state, 'name')
    const stateId = requiredString(node.state, 'id')
    if (stateName) issue.state = stateName
    if (stateId) issue.stateId = stateId
  }
  const teamId = relationId(node, 'team')
  const projectId = relationId(node, 'project')
  const assigneeId = relationId(node, 'assignee')
  if (teamId) issue.teamId = teamId
  if (projectId) issue.projectId = projectId
  if (assigneeId) issue.assigneeId = assigneeId

  const labels = isRecord(node.labels) ? node.labels.nodes : undefined
  if (!Array.isArray(labels)) {
    throw invalidResponse(operation, 'an issue with a labels connection', node)
  }
  issue.labels = labels.map((label) => {
    const name = isRecord(label) ? requiredString(label, 'name') : undefined
    if (!name) throw invalidResponse(operation, 'an issue label with a name', node)
    return name
  })

  for (const key of ['url', 'createdAt', 'updatedAt'] as const) {
    const value = requiredString(node, key)
    if (value) issue[key] = value
  }
  return issue
}

/**
 * Reads a mutation payload and checks its `success` flag.
 * @param operation - The provider operation, for errors.
 * @param data - The mutation's `data`.
 * @param field - The mutation field (e.g. `'issueCreate'`).
 * @returns The payload object.
 * @throws {LinearApiError} When the payload is malformed (callers check `success`).
 */
export const readPayload = (
  operation: string,
  data: Record<string, unknown>,
  field: string,
): Record<string, unknown> => {
  const payload = data[field]
  if (!isRecord(payload) || typeof payload.success !== 'boolean') {
    throw invalidResponse(operation, `a payload with a success flag at ${field}`, data)
  }
  return payload
}
