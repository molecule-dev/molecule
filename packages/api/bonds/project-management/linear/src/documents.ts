/**
 * The GraphQL documents this bond sends. Every one is a STATIC string: input
 * travels only in the request's `variables`, never inside a document, so no
 * title, description or id can change what a query does.
 *
 * @module
 */

/** The largest page Linear serves for a connection. */
export const LINEAR_MAX_PAGE_SIZE = 250

/**
 * How many label names are read per issue. Kept small so a full page of
 * issues stays well inside Linear's per-query complexity limit.
 */
export const LINEAR_ISSUE_LABELS_READ = 50

/** The issue fields every issue read selects. */
const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  priority
  url
  createdAt
  updatedAt
  state { id name }
  team { id }
  project { id }
  assignee { id }
  labels(first: ${LINEAR_ISSUE_LABELS_READ}) { nodes { name } }
`

/** One page of teams. Variables: `$first: Int!`, `$after: String`. */
export const LIST_TEAMS = `
query PmListTeams($first: Int!, $after: String) {
  teams(first: $first, after: $after) {
    nodes { id key name }
    pageInfo { hasNextPage endCursor }
  }
}
`

/** One page of projects. Variables: `$first: Int!`, `$after: String`. */
export const LIST_PROJECTS = `
query PmListProjects($first: Int!, $after: String) {
  projects(first: $first, after: $after) {
    nodes { id name description url status { name } }
    pageInfo { hasNextPage endCursor }
  }
}
`

/** Creates an issue. Variables: `$input: IssueCreateInput!`. */
export const CREATE_ISSUE = `
mutation PmCreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { ${ISSUE_FIELDS} }
  }
}
`

/** Reads one issue by UUID or identifier. Variables: `$id: String!`. */
export const GET_ISSUE = `
query PmGetIssue($id: String!) {
  issue(id: $id) { ${ISSUE_FIELDS} }
}
`

/** Updates an issue. Variables: `$id: String!`, `$input: IssueUpdateInput!`. */
export const UPDATE_ISSUE = `
mutation PmUpdateIssue($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) {
    success
    issue { ${ISSUE_FIELDS} }
  }
}
`

/** Moves an issue to the trash. Variables: `$id: String!`. */
export const DELETE_ISSUE = `
mutation PmDeleteIssue($id: String!) {
  issueDelete(id: $id) { success }
}
`

/**
 * One page of issues, newest first. Variables: `$first: Int!`,
 * `$after: String`, `$filter: IssueFilter`.
 */
export const LIST_ISSUES = `
query PmListIssues($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter) {
    nodes { ${ISSUE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}
`

/** Adds a comment to an issue. Variables: `$input: CommentCreateInput!`. */
export const ADD_COMMENT = `
mutation PmAddComment($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment { id body }
  }
}
`
