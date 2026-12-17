/**
 * One page of Jira's enhanced JQL search (`POST /rest/api/3/search/jql`),
 * which pages with an opaque `nextPageToken`.
 *
 * @module
 */

import { invalidResponse, isRecord, jiraRequest } from './client.js'

/** One search request. */
export interface SearchRequest {
  /** The JQL, built from checked values only (see `jql.ts`). */
  jql: string
  /** The page size. */
  maxResults: number
  /** The fields to return for each issue. */
  fields: readonly string[]
  /** The previous page's `nextPageToken`, for a later page. */
  nextPageToken?: string
}

/** One page of search results. */
export interface SearchPage {
  /** The issues on this page (unmapped). */
  issues: unknown[]
  /** The token for the next page; absent on the last page. */
  nextPageToken?: string
}

/**
 * Runs one page of a JQL search.
 * @param operation - The provider operation, for errors.
 * @param request - The JQL, page size, fields and token.
 * @returns The page's issues and the next token.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
export const searchIssues = async (
  operation: string,
  request: SearchRequest,
): Promise<SearchPage> => {
  const body = await jiraRequest({
    operation,
    method: 'POST',
    path: '/search/jql',
    body: {
      jql: request.jql,
      maxResults: request.maxResults,
      fields: [...request.fields],
      ...(request.nextPageToken === undefined ? {} : { nextPageToken: request.nextPageToken }),
    },
  })
  if (!isRecord(body) || !Array.isArray(body.issues)) {
    throw invalidResponse(operation, 'a page of search results', body)
  }
  const token = body.nextPageToken
  const hasToken = typeof token === 'string' && token !== ''
  if (body.isLast === true || (!hasToken && body.isLast === undefined)) {
    return { issues: body.issues }
  }
  if (!hasToken) {
    throw invalidResponse(operation, 'a page of search results with a next-page token', body)
  }
  return { issues: body.issues, nextPageToken: token }
}
