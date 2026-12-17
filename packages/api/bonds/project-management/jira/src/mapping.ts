/**
 * Maps Jira REST resources to the `@molecule/api-project-management` types,
 * and the interface's write fields to Jira's.
 *
 * - A Jira **project** is a `PmTeam` (it owns issues and workflows; its key
 *   prefixes issue keys).
 * - A Jira **epic** (an issue at hierarchy level 1) is a `PmProject`.
 *
 * @module
 */

import type { PmIssue, PmProject, PmTeam } from '@molecule/api-project-management'

import { adfToText, textToAdf } from './adf.js'
import { invalidResponse, isRecord } from './client.js'
import type { IssueWrite } from './validation.js'

/** The issue fields every issue read requests. */
export const ISSUE_FIELDS = [
  'summary',
  'description',
  'priority',
  'status',
  'project',
  'parent',
  'assignee',
  'labels',
  'created',
  'updated',
  'issuetype',
] as const

/** The fields an epic read (a `PmProject`) requests. */
export const EPIC_FIELDS = ['summary', 'description', 'status'] as const

/**
 * The Jira priority NAME each interface priority is written as (Jira's
 * default priority scheme). `0` (none) has no name: it is left out on create
 * and clears the priority on update.
 */
export const JIRA_PRIORITY_NAMES: Readonly<Record<1 | 2 | 3 | 4, string>> = {
  1: 'Highest',
  2: 'High',
  3: 'Medium',
  4: 'Low',
}

/** How Jira priority names read back (case-insensitive), including older default names. */
const PRIORITY_BY_NAME: Readonly<Record<string, number>> = {
  highest: 1,
  blocker: 1,
  critical: 1,
  high: 2,
  major: 2,
  medium: 3,
  normal: 3,
  low: 4,
  minor: 4,
  lowest: 4,
  trivial: 4,
}

/**
 * Reads a required non-empty string field.
 * @param node - The object.
 * @param key - The field.
 * @returns The string, or `undefined` when absent or not a non-empty string.
 */
const requiredString = (node: Record<string, unknown>, key: string): string | undefined => {
  const value = node[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads a nested object field.
 * @param node - The object.
 * @param key - The field.
 * @returns The nested object, or `undefined` when absent or `null`.
 */
const recordOf = (
  node: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined => {
  const value = node[key]
  return isRecord(value) ? value : undefined
}

/**
 * Converts a Jira timestamp (`2026-12-01T10:00:00.000+0000`) to ISO 8601 UTC.
 * @param value - The Jira value.
 * @returns The ISO timestamp, or `undefined` when absent or unreadable.
 */
export const isoTimestamp = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined
  const date = new Date(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/**
 * Reads a Jira priority as the interface's 0–4 scale.
 * @param value - The issue's `priority` field.
 * @returns `0` for no priority (`null`), 1–4 for a known name, `undefined`
 *   for a name outside Jira's default schemes or an absent field.
 */
export const priorityFromJira = (value: unknown): number | undefined => {
  if (value === null) return 0
  if (!isRecord(value) || typeof value.name !== 'string') return undefined
  return PRIORITY_BY_NAME[value.name.trim().toLowerCase()]
}

/**
 * Builds the link that opens an issue in Jira.
 * @param siteUrl - The site URL (`https://<JIRA_DOMAIN>`).
 * @param key - The issue key.
 * @returns The browse URL.
 */
export const browseUrl = (siteUrl: string, key: string): string =>
  `${siteUrl}/browse/${encodeURIComponent(key)}`

/**
 * Maps a Jira project to a team.
 * @param operation - The provider operation, for errors.
 * @param node - The project.
 * @returns The team.
 * @throws {JiraApiError} When a field is missing.
 */
export const toTeam = (operation: string, node: unknown): PmTeam => {
  if (isRecord(node)) {
    const id = requiredString(node, 'id')
    const key = requiredString(node, 'key')
    const name = requiredString(node, 'name')
    if (id && key && name) return { id, key, name }
  }
  throw invalidResponse(operation, 'a project with id, key and name', node)
}

/**
 * Reads an issue's id, key and fields.
 * @param operation - The provider operation, for errors.
 * @param node - The issue.
 * @returns The id, key, fields and summary.
 * @throws {JiraApiError} When one is missing.
 */
const issueParts = (
  operation: string,
  node: unknown,
): { id: string; key: string; fields: Record<string, unknown>; summary: string } => {
  if (isRecord(node)) {
    const id = requiredString(node, 'id')
    const key = requiredString(node, 'key')
    const fields = recordOf(node, 'fields')
    const summary = fields?.summary
    if (id && key && fields && typeof summary === 'string') return { id, key, fields, summary }
  }
  throw invalidResponse(operation, 'an issue with id, key and a summary', node)
}

/**
 * Converts an ADF description to text.
 * @param value - The `description` field.
 * @returns The text, or `undefined` when there is none.
 */
const descriptionOf = (value: unknown): string | undefined => {
  const text = adfToText(value)
  return text.trim() === '' ? undefined : text
}

/**
 * Maps a Jira epic to a project. `state` is the epic's status name.
 * @param operation - The provider operation, for errors.
 * @param node - The epic issue.
 * @param siteUrl - The site URL, for the link.
 * @returns The project.
 * @throws {JiraApiError} When a field is missing.
 */
export const toProject = (operation: string, node: unknown, siteUrl: string): PmProject => {
  const { id, key, fields, summary } = issueParts(operation, node)
  const project: PmProject = { id, name: summary, url: browseUrl(siteUrl, key) }
  const description = descriptionOf(fields.description)
  const state = recordOf(fields, 'status')
  const stateName = state ? requiredString(state, 'name') : undefined
  if (description !== undefined) project.description = description
  if (stateName) project.state = stateName
  return project
}

/**
 * Reads the epic an issue belongs to: its parent, when that parent sits one
 * level above a standard issue (hierarchy level 1). A sub-task's parent is a
 * standard issue, not an epic, so it gives none.
 * @param fields - The issue's fields.
 * @returns The epic's id, or `undefined`.
 */
const epicIdOf = (fields: Record<string, unknown>): string | undefined => {
  const parent = recordOf(fields, 'parent')
  const parentId = parent ? requiredString(parent, 'id') : undefined
  if (!parent || !parentId) return undefined
  const parentType = recordOf(recordOf(parent, 'fields') ?? {}, 'issuetype')
  const parentLevel = parentType?.hierarchyLevel
  if (parentLevel === 1) return parentId
  if (parentLevel !== undefined) return undefined
  return recordOf(fields, 'issuetype')?.hierarchyLevel === 0 ? parentId : undefined
}

/**
 * Maps a Jira issue. `labels` is always present (empty when none);
 * `state` / `stateId` are the status's name and id; `teamId` is the Jira
 * project id and `projectId` the epic id.
 * @param operation - The provider operation, for errors.
 * @param node - The issue.
 * @param siteUrl - The site URL, for the link.
 * @returns The issue.
 * @throws {JiraApiError} When a required field is missing.
 */
export const toIssue = (operation: string, node: unknown, siteUrl: string): PmIssue => {
  const { id, key, fields, summary } = issueParts(operation, node)
  const issue: PmIssue = { id, identifier: key, title: summary }

  const description = descriptionOf(fields.description)
  if (description !== undefined) issue.description = description
  const priority = priorityFromJira(fields.priority)
  if (priority !== undefined) issue.priority = priority

  const status = recordOf(fields, 'status')
  const stateName = status ? requiredString(status, 'name') : undefined
  const stateId = status ? requiredString(status, 'id') : undefined
  if (stateName) issue.state = stateName
  if (stateId) issue.stateId = stateId

  const project = recordOf(fields, 'project')
  const teamId = project ? requiredString(project, 'id') : undefined
  const projectId = epicIdOf(fields)
  const assignee = recordOf(fields, 'assignee')
  const assigneeId = assignee ? requiredString(assignee, 'accountId') : undefined
  if (teamId) issue.teamId = teamId
  if (projectId) issue.projectId = projectId
  if (assigneeId) issue.assigneeId = assigneeId

  const labels = fields.labels
  issue.labels = Array.isArray(labels)
    ? labels.filter((label): label is string => typeof label === 'string' && label !== '')
    : []

  issue.url = browseUrl(siteUrl, key)
  const createdAt = isoTimestamp(fields.created)
  const updatedAt = isoTimestamp(fields.updated)
  if (createdAt) issue.createdAt = createdAt
  if (updatedAt) issue.updatedAt = updatedAt
  return issue
}

/**
 * Converts checked write fields to Jira's `fields` object. The status is not
 * a field in Jira (it changes through a transition), so `stateId` is left out.
 * @param write - The checked fields.
 * @param mode - `'create'` leaves out a blank description and priority `0`
 *   (Jira applies its defaults); `'update'` sends them as `null` (clearing them).
 * @returns The Jira fields (only those present).
 */
export const toJiraFields = (
  write: IssueWrite,
  mode: 'create' | 'update',
): Record<string, unknown> => {
  const fields: Record<string, unknown> = {}
  if (write.title !== undefined) fields.summary = write.title
  if (write.description !== undefined) {
    if (write.description.trim() !== '') fields.description = textToAdf(write.description)
    else if (mode === 'update') fields.description = null
  }
  if (write.priority !== undefined) {
    if (write.priority !== 0) {
      fields.priority = { name: JIRA_PRIORITY_NAMES[write.priority as 1 | 2 | 3 | 4] }
    } else if (mode === 'update') {
      fields.priority = null
    }
  }
  if (write.projectId !== undefined) fields.parent = { id: write.projectId }
  if (write.assigneeId !== undefined) fields.assignee = { accountId: write.assigneeId }
  if (write.labelIds !== undefined) fields.labels = [...write.labelIds]
  return fields
}
