/**
 * Issues and comments.
 *
 * @module
 */

import type {
  CreateIssueInput,
  ListIssuesOptions,
  PmIssue,
  PmIssuePage,
  UpdateIssueInput,
} from '@molecule/api-project-management'

import { invalidResponse, isRecord, linearRequest, unsuccessful } from './client.js'
import {
  ADD_COMMENT,
  CREATE_ISSUE,
  DELETE_ISSUE,
  GET_ISSUE,
  LIST_ISSUES,
  UPDATE_ISSUE,
} from './documents.js'
import { readPage, readPayload, toIssue } from './mapping.js'
import {
  isIssueRef,
  issueRef,
  nonBlank,
  toCreateInput,
  toIssueListQuery,
  toUpdateInput,
} from './validation.js'

/**
 * Reads the issue a successful issue mutation returned.
 * @param operation - The provider operation.
 * @param data - The mutation's `data`.
 * @param field - The mutation field.
 * @returns The issue.
 * @throws {LinearApiError} When the mutation failed or returned no issue.
 */
const mutatedIssue = (operation: string, data: Record<string, unknown>, field: string): PmIssue => {
  const payload = readPayload(operation, data, field)
  if (!payload.success) throw unsuccessful(operation, data)
  if (!isRecord(payload.issue)) throw invalidResponse(operation, `an issue at ${field}`, data)
  return toIssue(operation, payload.issue)
}

/**
 * Creates an issue.
 * @param input - The new issue's fields.
 * @returns The created issue.
 * @throws {TypeError} When a field is missing, unknown or has the wrong form.
 * @throws {LinearApiError} When Linear rejects the issue or gives no usable answer.
 */
export const createIssue = async (input: CreateIssueInput): Promise<PmIssue> => {
  const operation = 'createIssue'
  const variables = { input: toCreateInput(input) }
  const data = await linearRequest({ operation, query: CREATE_ISSUE, variables })
  return mutatedIssue(operation, data, 'issueCreate')
}

/**
 * Reads one issue by its UUID or identifier.
 * @param id - The issue's id or identifier (`ENG-123`).
 * @returns The issue, or `null` when no accessible issue has that id (or the
 *   value cannot be an issue id at all).
 * @throws {TypeError} When `id` is not a string.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export const getIssue = async (id: string): Promise<PmIssue | null> => {
  const operation = 'getIssue'
  if (typeof id !== 'string') {
    throw new TypeError(`${operation}: id must be a string (PmIssue.id or an identifier)`)
  }
  if (!isIssueRef(id)) return null
  const data = await linearRequest({
    operation,
    query: GET_ISSUE,
    variables: { id },
    allowNotFound: true,
  })
  if (data === null) return null
  if (!isRecord(data.issue)) throw invalidResponse(operation, 'an issue', data)
  return toIssue(operation, data.issue)
}

/**
 * Updates an issue. Only the fields present are written.
 * @param id - The issue's id or identifier.
 * @param input - The fields to change.
 * @returns The issue after the update.
 * @throws {TypeError} When the id or a field has the wrong form.
 * @throws {LinearApiError} When no issue has that id, Linear rejects the
 *   change, or Linear gives no usable answer.
 */
export const updateIssue = async (id: string, input: UpdateIssueInput): Promise<PmIssue> => {
  const operation = 'updateIssue'
  const variables = { id: issueRef(operation, id), input: toUpdateInput(input) }
  const data = await linearRequest({ operation, query: UPDATE_ISSUE, variables })
  return mutatedIssue(operation, data, 'issueUpdate')
}

/**
 * Moves an issue to Linear's trash (restorable for 30 days). Resolves when
 * the issue is gone, including when it never existed.
 * @param id - The issue's id or identifier.
 * @throws {TypeError} When the id has the wrong form.
 * @throws {LinearApiError} When Linear refuses or gives no usable answer.
 */
export const deleteIssue = async (id: string): Promise<void> => {
  const operation = 'deleteIssue'
  const data = await linearRequest({
    operation,
    query: DELETE_ISSUE,
    variables: { id: issueRef(operation, id) },
    allowNotFound: true,
  })
  if (data === null) return
  if (!readPayload(operation, data, 'issueDelete').success) throw unsuccessful(operation, data)
}

/**
 * Lists one page of issues, newest first.
 * @param options - Team / project / assignee filters and paging.
 * @returns The page, with `nextCursor` when more remain.
 * @throws {TypeError} When an option is unknown or has the wrong form.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export const listIssues = async (options?: ListIssuesOptions): Promise<PmIssuePage> => {
  const operation = 'listIssues'
  const variables = { ...toIssueListQuery(options) }
  const data = await linearRequest({ operation, query: LIST_ISSUES, variables })
  const page = readPage(operation, data, 'issues')
  const issues = page.nodes.map((node) => toIssue(operation, node))
  return page.nextCursor ? { issues, nextCursor: page.nextCursor } : { issues }
}

/**
 * Adds a Markdown comment to an issue.
 * @param issueId - The issue's id or identifier.
 * @param body - The comment text; non-blank.
 * @returns The created comment's id and body.
 * @throws {TypeError} When the id or body has the wrong form.
 * @throws {LinearApiError} When no issue has that id, Linear rejects the
 *   comment, or Linear gives no usable answer.
 */
export const addComment = async (
  issueId: string,
  body: string,
): Promise<{ id: string; body: string }> => {
  const operation = 'addComment'
  const input = { issueId: issueRef(operation, issueId), body: nonBlank(operation, 'body', body) }
  const data = await linearRequest({ operation, query: ADD_COMMENT, variables: { input } })
  const payload = readPayload(operation, data, 'commentCreate')
  if (!payload.success) throw unsuccessful(operation, data)
  const comment = payload.comment
  if (
    isRecord(comment) &&
    typeof comment.id === 'string' &&
    comment.id !== '' &&
    typeof comment.body === 'string'
  ) {
    return { id: comment.id, body: comment.body }
  }
  throw invalidResponse(operation, 'a comment with an id and body', data)
}
