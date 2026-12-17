/**
 * Linear project management provider.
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
 * The Linear provider. Bond it with `setProvider(provider)` from
 * `@molecule/api-project-management`. Credentials are read from the
 * environment on each call (`LINEAR_API_KEY`, `LINEAR_BASE_URL`), never at
 * import time.
 */
export const provider: ProjectManagementProvider = {
  name: 'linear',
  listTeams,
  listProjects,
  createIssue,
  getIssue,
  updateIssue,
  deleteIssue,
  listIssues,
  addComment,
}
