/**
 * Jira project management provider.
 *
 * @module
 */

import type { ProjectManagementProvider } from '@molecule/api-project-management'

import {
  addComment,
  createIssue,
  deleteIssue,
  getIssue,
  listIssues,
  updateIssue,
} from './issues.js'
import { listProjects, listTeams } from './teams.js'

/**
 * The Jira Cloud provider. Bond it with `setProvider(provider)` from
 * `@molecule/api-project-management`. Credentials are read from the
 * environment on each call (`JIRA_DOMAIN`, `JIRA_EMAIL`, `JIRA_API_TOKEN`,
 * `JIRA_BASE_URL`), never at import time.
 */
export const provider: ProjectManagementProvider = {
  name: 'jira',
  listTeams,
  listProjects,
  createIssue,
  getIssue,
  updateIssue,
  deleteIssue,
  listIssues,
  addComment,
}
