/**
 * Project management bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-project-management-linear`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions, which delegate to the bonded provider.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  CreateIssueInput,
  ListIssuesOptions,
  PmIssue,
  PmIssuePage,
  PmProject,
  PmTeam,
  ProjectManagementProvider,
  UpdateIssueInput,
} from './types.js'

/** The bond category project management providers are registered under. */
export const BOND_TYPE = 'project-management'
expectBond(BOND_TYPE)

/**
 * Registers a project management provider as the active singleton. Called
 * once during application startup with a bond package's `provider`.
 *
 * @param provider - The project management provider implementation to bond.
 */
export const setProvider = (provider: ProjectManagementProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded project management provider, or `undefined` when none
 * is bonded. Use `requireProvider()` (or a convenience function) on paths that
 * must reach the provider.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): ProjectManagementProvider | undefined => {
  return bondGet<ProjectManagementProvider>(BOND_TYPE)
}

/**
 * Checks whether a project management provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded project management provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no project management provider has been bonded.
 */
export const requireProvider = (): ProjectManagementProvider => {
  return bondRequire<ProjectManagementProvider>(BOND_TYPE)
}

/**
 * Lists every team the bonded provider's credentials can access.
 *
 * @returns All accessible teams.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const listTeams = async (): Promise<PmTeam[]> => {
  return requireProvider().listTeams()
}

/**
 * Lists projects through the bonded provider.
 *
 * @param options - `limit`: the most projects to return.
 * @returns The projects.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const listProjects = async (options?: { limit?: number }): Promise<PmProject[]> => {
  return requireProvider().listProjects(options)
}

/**
 * Creates an issue through the bonded provider.
 *
 * @param input - The new issue's fields; `teamId` (an id from `listTeams()`) and `title` are required.
 * @returns The created issue.
 * @throws {Error} If no provider has been bonded, the input is invalid, or the provider rejected it.
 */
export const createIssue = async (input: CreateIssueInput): Promise<PmIssue> => {
  return requireProvider().createIssue(input)
}

/**
 * Reads one issue through the bonded provider.
 *
 * @param id - The issue's id.
 * @returns The issue, or `null` when no accessible issue has that id.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const getIssue = async (id: string): Promise<PmIssue | null> => {
  return requireProvider().getIssue(id)
}

/**
 * Changes an issue through the bonded provider. Only the fields present are
 * written; `labelIds` replaces the issue's labels.
 *
 * @param id - The issue's id.
 * @param input - The fields to change.
 * @returns The issue after the update.
 * @throws {Error} If no provider has been bonded, no issue has that id, or the provider rejected it.
 */
export const updateIssue = async (id: string, input: UpdateIssueInput): Promise<PmIssue> => {
  return requireProvider().updateIssue(id, input)
}

/**
 * Deletes an issue through the bonded provider. Resolves once the issue is
 * gone, including when it never existed.
 *
 * @param id - The issue's id.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const deleteIssue = async (id: string): Promise<void> => {
  return requireProvider().deleteIssue(id)
}

/**
 * Lists one page of issues, newest first, through the bonded provider.
 *
 * @param options - Team / project / assignee filters and paging.
 * @returns One page, with `nextCursor` when more remain.
 * @throws {Error} If no provider has been bonded or the provider could not answer.
 */
export const listIssues = async (options?: ListIssuesOptions): Promise<PmIssuePage> => {
  return requireProvider().listIssues(options)
}

/**
 * Adds a comment to an issue through the bonded provider.
 *
 * @param issueId - The issue's id.
 * @param body - The comment text as Markdown; non-blank.
 * @returns The created comment's id and body.
 * @throws {Error} If no provider has been bonded, no issue has that id, or the provider rejected it.
 */
export const addComment = async (
  issueId: string,
  body: string,
): Promise<{ id: string; body: string }> => {
  return requireProvider().addComment(issueId, body)
}
