/**
 * Teams (Jira projects) and projects (Jira epics): read in full, or up to a
 * limit, by following Jira's paging.
 *
 * @module
 */

import type { PmProject, PmTeam } from '@molecule/api-project-management'

import { invalidResponse, isRecord, jiraRequest } from './client.js'
import { jiraSiteUrl } from './config.js'
import { epicListJql } from './jql.js'
import { EPIC_FIELDS, toProject, toTeam } from './mapping.js'
import { searchIssues } from './search.js'
import { isNumericId, toProjectLimit } from './validation.js'

/** The largest page `GET /project/search` serves. */
export const JIRA_PROJECT_PAGE_SIZE = 100

/** The largest page of epics requested per search call. */
const EPIC_PAGE_SIZE = 100

/** The most pages one listing follows, so a misbehaving server cannot loop it forever. */
export const JIRA_MAX_PAGES = 1000

/**
 * Lists every Jira project the account can browse, as teams (ordered by key).
 * @returns All accessible projects.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
export const listTeams = async (): Promise<PmTeam[]> => {
  const operation = 'listTeams'
  const teams: PmTeam[] = []
  let startAt = 0
  for (let page = 0; page < JIRA_MAX_PAGES; page += 1) {
    const body = await jiraRequest({
      operation,
      path: '/project/search',
      query: { startAt, maxResults: JIRA_PROJECT_PAGE_SIZE, orderBy: 'key' },
    })
    if (!isRecord(body) || !Array.isArray(body.values)) {
      throw invalidResponse(operation, 'a page of projects', body)
    }
    teams.push(...body.values.map((node) => toTeam(operation, node)))
    startAt += body.values.length
    const total = typeof body.total === 'number' ? body.total : undefined
    if (
      body.isLast === true ||
      body.values.length === 0 ||
      (total !== undefined && startAt >= total)
    ) {
      return teams
    }
  }
  throw invalidResponse(
    operation,
    `a project list that ends within ${JIRA_MAX_PAGES} pages`,
    undefined,
  )
}

/**
 * Reads the ids of the issue types at hierarchy level 1 (Jira's epics, under
 * any name).
 * @param operation - The provider operation.
 * @returns The distinct epic-level issue type ids.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
const epicTypeIds = async (operation: string): Promise<string[]> => {
  const body = await jiraRequest({ operation, path: '/issuetype' })
  if (!Array.isArray(body)) throw invalidResponse(operation, 'a list of issue types', body)
  const ids = new Set<string>()
  for (const type of body) {
    if (isRecord(type) && type.hierarchyLevel === 1 && isNumericId(type.id)) ids.add(type.id)
  }
  return [...ids]
}

/**
 * Lists the account's epics, newest first, as projects — all of them, or
 * the first `limit`. Epics are found by hierarchy level, so a renamed epic
 * type is still found.
 * @param options - `limit`: the most projects to return.
 * @returns The projects (empty when the site has no epic-level issue type).
 * @throws {TypeError} When an option is unknown or has the wrong form.
 * @throws {JiraApiError} When Jira gives no usable answer.
 */
export const listProjects = async (options?: { limit?: number }): Promise<PmProject[]> => {
  const operation = 'listProjects'
  const limit = toProjectLimit(options)
  const typeIds = await epicTypeIds(operation)
  if (typeIds.length === 0) return []
  const jql = epicListJql(typeIds)
  const siteUrl = jiraSiteUrl()

  const projects: PmProject[] = []
  const seen = new Set<string>()
  let nextPageToken: string | undefined
  for (let page = 0; page < JIRA_MAX_PAGES && projects.length < limit; page += 1) {
    const result = await searchIssues(operation, {
      jql,
      maxResults: Math.min(EPIC_PAGE_SIZE, limit - projects.length),
      fields: EPIC_FIELDS,
      nextPageToken,
    })
    for (const node of result.issues.slice(0, limit - projects.length)) {
      projects.push(toProject(operation, node, siteUrl))
    }
    if (!result.nextPageToken) return projects
    if (seen.has(result.nextPageToken)) {
      throw invalidResponse(operation, 'a new token on each page of epics', result)
    }
    seen.add(result.nextPageToken)
    nextPageToken = result.nextPageToken
  }
  if (projects.length >= limit) return projects
  throw invalidResponse(
    operation,
    `an epic list that ends within ${JIRA_MAX_PAGES} pages`,
    undefined,
  )
}
