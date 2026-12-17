/**
 * Builds JQL from caller values without ever letting a value change the
 * query: numeric ids must be digits only and are written as bare numbers;
 * every other value is written as a double-quoted JQL string with `\` and `"`
 * escaped, and control characters are refused.
 *
 * @see https://support.atlassian.com/jira-software-cloud/docs/what-is-advanced-search-in-jira-cloud/
 *
 * @module
 */

/** A Jira numeric id: 1–18 digits, no leading zero. */
const NUMERIC_ID = /^[1-9][0-9]{0,17}$/

/**
 * Whether a string holds a control character (U+0000–U+001F or U+007F),
 * which has no place in a JQL value.
 * @param value - The string.
 * @returns `true` when one is present.
 */
const hasControlCharacter = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Quotes a value as a JQL string literal: wrapped in double quotes with every
 * `\` and `"` escaped, so the value can only ever be a value — never an
 * operator, a clause or an `ORDER BY`.
 * @param value - The value.
 * @returns The quoted literal (e.g. `"5b10a2844c20165700ede21g"`).
 * @throws {TypeError} When the value is not a string or holds a control character.
 */
export const jqlString = (value: string): string => {
  if (typeof value !== 'string' || hasControlCharacter(value)) {
    throw new TypeError('JQL string values must be strings without control characters')
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Writes a Jira numeric id (a project, issue, status or issue type id) as a
 * bare JQL number.
 * @param value - The id.
 * @returns The id.
 * @throws {TypeError} When it is not 1–18 digits.
 */
export const jqlNumber = (value: string): string => {
  if (typeof value !== 'string' || !NUMERIC_ID.test(value)) {
    throw new TypeError('JQL numeric ids must be 1–18 digits')
  }
  return value
}

/** The filters `listIssues()` turns into JQL (already checked). */
export interface IssueJqlFilters {
  /** A Jira project id. */
  teamId?: string
  /** An epic's issue id. */
  projectId?: string
  /** An Atlassian account id. */
  assigneeId?: string
}

/**
 * The search restriction used when no filter is given: Jira's enhanced
 * search refuses an unbounded query, and every issue has a project.
 */
export const JQL_ALL_ISSUES = 'project IS NOT EMPTY'

/**
 * Builds the `listIssues()` query: the filters joined with `AND`, newest
 * first.
 * @param filters - The checked filters.
 * @returns The JQL.
 * @throws {TypeError} When a value has the wrong form (defense in depth: the
 *   caller checks first).
 */
export const issueListJql = (filters: IssueJqlFilters): string => {
  const clauses: string[] = []
  if (filters.teamId !== undefined) clauses.push(`project = ${jqlNumber(filters.teamId)}`)
  if (filters.projectId !== undefined) clauses.push(`parent = ${jqlNumber(filters.projectId)}`)
  if (filters.assigneeId !== undefined) clauses.push(`assignee = ${jqlString(filters.assigneeId)}`)
  const where = clauses.length > 0 ? clauses.join(' AND ') : JQL_ALL_ISSUES
  return `${where} ORDER BY created DESC`
}

/**
 * Builds the `listProjects()` query: every issue of the given (epic-level)
 * issue types, newest first.
 * @param issueTypeIds - The issue type ids (digits).
 * @returns The JQL.
 * @throws {TypeError} When the list is empty or an id is not digits.
 */
export const epicListJql = (issueTypeIds: readonly string[]): string => {
  if (issueTypeIds.length === 0) throw new TypeError('epicListJql needs at least one issue type id')
  return `issuetype in (${issueTypeIds.map(jqlNumber).join(', ')}) ORDER BY created DESC`
}
