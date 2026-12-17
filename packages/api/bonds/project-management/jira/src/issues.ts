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

import { adfToText, textToAdf } from './adf.js'
import { failure, invalidResponse, isRecord, JiraApiError, jiraRequest } from './client.js'
import { jiraSiteUrl } from './config.js'
import { issueListJql } from './jql.js'
import { ISSUE_FIELDS, toIssue, toJiraFields } from './mapping.js'
import { searchIssues } from './search.js'
import {
  isIssueRef,
  isNumericId,
  issueRef,
  nonBlank,
  toCreateInput,
  toIssueListQuery,
  toUpdateInput,
} from './validation.js'

/** The issue type name `createIssue()` prefers among a project's standard types. */
export const JIRA_PREFERRED_ISSUE_TYPE = 'Task'

/**
 * The path of one issue resource.
 * @param ref - The checked issue id or key.
 * @param rest - A sub-resource (e.g. `'/comment'`).
 * @returns The path.
 */
const issuePath = (ref: string, rest = ''): string => `/issue/${encodeURIComponent(ref)}${rest}`

/**
 * Reads one issue.
 * @param operation - The provider operation.
 * @param ref - The checked issue id or key.
 * @returns The issue, or `null` when Jira answers 404.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
const readIssue = async (operation: string, ref: string): Promise<PmIssue | null> => {
  const body = await jiraRequest({
    operation,
    path: issuePath(ref),
    query: { fields: ISSUE_FIELDS.join(',') },
    allowNotFound: true,
  })
  if (body === null) return null
  return toIssue(operation, body, jiraSiteUrl())
}

/**
 * Builds (and reports) the error for an issue that disappeared mid-call.
 * @param operation - The provider operation.
 * @param ref - The issue id or key.
 * @returns The error to throw.
 */
const issueGone = (operation: string, ref: string): JiraApiError =>
  failure(
    'JiraIssueNotFound',
    new JiraApiError(
      `Jira ${operation}: issue ${ref} does not exist or the account cannot see it`,
      { operation },
    ),
  )

/**
 * Picks the issue type a new issue gets: the project's standard (hierarchy
 * level 0, non-sub-task) type named "Task", or else its first standard type.
 * @param operation - The provider operation.
 * @param project - The project resource (`GET /project/{id}`).
 * @returns The issue type id.
 * @throws {JiraApiError} When the project has no standard issue type.
 */
const chooseIssueType = (operation: string, project: unknown): string => {
  const types = isRecord(project) && Array.isArray(project.issueTypes) ? project.issueTypes : null
  if (types === null) throw invalidResponse(operation, 'a project with its issue types', project)
  const standard = types.filter(
    (type): type is Record<string, unknown> & { id: string } =>
      isRecord(type) && type.hierarchyLevel === 0 && type.subtask !== true && isNumericId(type.id),
  )
  const preferred = standard.find(
    (type) =>
      typeof type.name === 'string' &&
      type.name.trim().toLowerCase() === JIRA_PREFERRED_ISSUE_TYPE.toLowerCase(),
  )
  const chosen = preferred ?? standard[0]
  if (chosen) return chosen.id
  throw failure(
    'JiraNoStandardIssueType',
    new JiraApiError(
      `Jira ${operation}: the project has no standard issue type (hierarchy level 0) to create ` +
        'an issue with',
      { operation, body: project },
    ),
  )
}

/**
 * Finds the transition that moves an issue to a status. Runs before any
 * write, so an unreachable status fails without changing the issue.
 * @param operation - The provider operation.
 * @param ref - The checked issue id or key.
 * @param stateId - The target status id.
 * @returns The transition id, or `null` when the issue is already in that status.
 * @throws {JiraApiError} When no issue has that id, no transition reaches the
 *   status, or Jira gives no usable answer.
 */
const transitionTo = async (
  operation: string,
  ref: string,
  stateId: string,
): Promise<string | null> => {
  const body = await jiraRequest({ operation, path: issuePath(ref, '/transitions') })
  if (!isRecord(body) || !Array.isArray(body.transitions)) {
    throw invalidResponse(operation, 'a list of transitions', body)
  }
  const transitions = body.transitions.filter(
    (transition): transition is Record<string, unknown> =>
      isRecord(transition) && transition.isAvailable !== false,
  )
  for (const transition of transitions) {
    const to = transition.to
    if (isRecord(to) && to.id === stateId && typeof transition.id === 'string') {
      return transition.id
    }
  }
  const current = await readIssue(operation, ref)
  if (current === null) throw issueGone(operation, ref)
  if (current.stateId === stateId) return null
  const reachable = transitions
    .map((transition) => transition.to)
    .filter((to): to is Record<string, unknown> => isRecord(to) && typeof to.id === 'string')
    .map((to) => `${typeof to.name === 'string' ? to.name : 'status'} (${String(to.id)})`)
  throw failure(
    'JiraTransitionUnavailable',
    new JiraApiError(
      `Jira ${operation}: no transition from status "${current.state ?? current.stateId ?? '?'}" ` +
        `reaches stateId ${stateId}; reachable states: ${reachable.join(', ') || 'none'}`,
      { operation },
    ),
  )
}

/**
 * Moves an issue through a transition.
 * @param operation - The provider operation.
 * @param ref - The checked issue id or key.
 * @param transitionId - The transition id.
 * @throws {JiraApiError} When Jira refuses the transition or gives no usable answer.
 */
const applyTransition = async (
  operation: string,
  ref: string,
  transitionId: string,
): Promise<void> => {
  await jiraRequest({
    operation,
    method: 'POST',
    path: issuePath(ref, '/transitions'),
    body: { transition: { id: transitionId } },
  })
}

/**
 * Wraps a failure that happened after `createIssue()` created the issue, so
 * the caller learns the issue exists (and its id) instead of retrying into a
 * duplicate. Not reported again: the inner failure already was.
 * @param id - The created issue's id.
 * @param key - The created issue's key, when known.
 * @param error - The failure.
 * @returns The error to throw.
 */
const createdButFailed = (id: string, key: string | undefined, error: unknown): JiraApiError => {
  const inner = error instanceof JiraApiError ? error : undefined
  const reason = error instanceof Error ? error.message : String(error)
  return new JiraApiError(
    `Jira createIssue created issue ${key ?? id} (id ${id}) but could not finish: ${reason}. ` +
      'The issue exists — do not create it again; fix the cause and call updateIssue() on it.',
    {
      operation: 'createIssue',
      issueId: id,
      cause: error,
      ...(inner
        ? {
            status: inner.status,
            errorMessages: inner.errorMessages,
            fieldErrors: inner.fieldErrors,
            retryAfterSeconds: inner.retryAfterSeconds,
            body: inner.body,
          }
        : {}),
    },
  )
}

/**
 * Creates an issue in a Jira project, then moves it to `stateId` when one is
 * given (Jira always creates an issue in its workflow's first status).
 * @param input - The new issue's fields.
 * @returns The created issue.
 * @throws {TypeError} When a field is missing, unknown or has the wrong form.
 * @throws {JiraApiError} When Jira rejects the issue or gives no usable answer;
 *   when the issue was created but a later step failed, `issueId` is set.
 */
export const createIssue = async (input: CreateIssueInput): Promise<PmIssue> => {
  const operation = 'createIssue'
  const create = toCreateInput(input)
  const project = await jiraRequest({
    operation,
    path: `/project/${encodeURIComponent(create.teamId)}`,
  })
  const fields = {
    project: { id: create.teamId },
    issuetype: { id: chooseIssueType(operation, project) },
    ...toJiraFields(create, 'create'),
  }
  const created = await jiraRequest({ operation, method: 'POST', path: '/issue', body: { fields } })
  if (!isRecord(created) || !isNumericId(created.id)) {
    throw invalidResponse(operation, 'a created issue with an id', created)
  }
  const id = created.id
  const key = typeof created.key === 'string' && created.key !== '' ? created.key : undefined
  try {
    if (create.stateId !== undefined) {
      const transitionId = await transitionTo(operation, id, create.stateId)
      if (transitionId !== null) await applyTransition(operation, id, transitionId)
    }
    const issue = await readIssue(operation, id)
    if (issue === null) throw issueGone(operation, id)
    return issue
  } catch (error) {
    throw createdButFailed(id, key, error)
  }
}

/**
 * Reads one issue by its id or key.
 * @param id - The issue's id or key (`ENG-123`).
 * @returns The issue, or `null` when no accessible issue has that id (or the
 *   value cannot be an issue id at all).
 * @throws {TypeError} When `id` is not a string.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
export const getIssue = async (id: string): Promise<PmIssue | null> => {
  const operation = 'getIssue'
  if (typeof id !== 'string') {
    throw new TypeError(`${operation}: id must be a string (PmIssue.id or an issue key)`)
  }
  if (!isIssueRef(id)) return null
  return readIssue(operation, id)
}

/**
 * Updates an issue. Only the fields present are written; `stateId` moves the
 * issue through the workflow transition that reaches that status, checked
 * before anything is written.
 * @param id - The issue's id or key.
 * @param input - The fields to change.
 * @returns The issue after the update.
 * @throws {TypeError} When the id or a field has the wrong form.
 * @throws {JiraApiError} When no issue has that id, no transition reaches
 *   `stateId`, Jira rejects the change, or Jira gives no usable answer.
 */
export const updateIssue = async (id: string, input: UpdateIssueInput): Promise<PmIssue> => {
  const operation = 'updateIssue'
  const ref = issueRef(operation, id)
  const write = toUpdateInput(input)
  const transitionId =
    write.stateId === undefined ? null : await transitionTo(operation, ref, write.stateId)
  const fields = toJiraFields(write, 'update')
  if (Object.keys(fields).length > 0) {
    await jiraRequest({ operation, method: 'PUT', path: issuePath(ref), body: { fields } })
  }
  if (transitionId !== null) await applyTransition(operation, ref, transitionId)
  const issue = await readIssue(operation, ref)
  if (issue === null) throw issueGone(operation, ref)
  return issue
}

/**
 * Deletes an issue permanently. Resolves when the issue is gone, including
 * when it never existed. Jira refuses to delete an issue that has sub-tasks
 * (HTTP 400): they are never deleted implicitly.
 * @param id - The issue's id or key.
 * @throws {TypeError} When the id has the wrong form.
 * @throws {JiraApiError} When Jira refuses or gives no usable answer.
 */
export const deleteIssue = async (id: string): Promise<void> => {
  const operation = 'deleteIssue'
  await jiraRequest({
    operation,
    method: 'DELETE',
    path: issuePath(issueRef(operation, id)),
    allowNotFound: true,
  })
}

/**
 * Lists one page of issues, newest first.
 * @param options - Team (Jira project) / project (epic) / assignee filters and paging.
 * @returns The page, with `nextCursor` when more remain.
 * @throws {TypeError} When an option is unknown or has the wrong form.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
export const listIssues = async (options?: ListIssuesOptions): Promise<PmIssuePage> => {
  const operation = 'listIssues'
  const query = toIssueListQuery(options)
  const page = await searchIssues(operation, {
    jql: issueListJql(query),
    maxResults: query.maxResults,
    fields: ISSUE_FIELDS,
    nextPageToken: query.nextPageToken,
  })
  const siteUrl = jiraSiteUrl()
  const issues = page.issues.map((node) => toIssue(operation, node, siteUrl))
  return page.nextPageToken ? { issues, nextCursor: page.nextPageToken } : { issues }
}

/**
 * Adds a plain-text comment to an issue (sent as ADF).
 * @param issueId - The issue's id or key.
 * @param body - The comment text; non-blank.
 * @returns The created comment's id and its body as Jira stored it, in plain text.
 * @throws {TypeError} When the id or body has the wrong form.
 * @throws {JiraApiError} When no issue has that id, Jira rejects the comment,
 *   or Jira gives no usable answer.
 */
export const addComment = async (
  issueId: string,
  body: string,
): Promise<{ id: string; body: string }> => {
  const operation = 'addComment'
  const ref = issueRef(operation, issueId)
  const text = nonBlank(operation, 'body', body)
  const comment = await jiraRequest({
    operation,
    method: 'POST',
    path: issuePath(ref, '/comment'),
    body: { body: textToAdf(text) },
  })
  if (
    isRecord(comment) &&
    typeof comment.id === 'string' &&
    comment.id !== '' &&
    (isRecord(comment.body) || typeof comment.body === 'string')
  ) {
    return { id: comment.id, body: adfToText(comment.body) }
  }
  throw invalidResponse(operation, 'a comment with an id and body', comment)
}
