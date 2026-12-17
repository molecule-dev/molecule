/**
 * Input checks run before any request, so a wrong argument fails with a
 * message naming the fix instead of Jira's generic field error.
 *
 * @module
 */

/** A Jira numeric id (project, issue, status, issue type): 1–18 digits, no leading zero. */
const NUMERIC_ID = /^[1-9][0-9]{0,17}$/

/** A Jira issue key: the project key, a dash and the issue number (`ENG-123`). */
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,254}-[1-9][0-9]{0,17}$/

/**
 * An Atlassian account id: letters, digits, `:`, `_` and `-` (e.g.
 * `5b10a2844c20165700ede21g` or `557058:f58131cb-b67d-43c7-b30d-6b58d40bd077`).
 */
const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/

/** A Jira label: 1–255 characters without whitespace. */
const LABEL = /^\S{1,255}$/u

/** The default page size of `listIssues()`. */
export const JIRA_DEFAULT_ISSUE_PAGE_SIZE = 50

/** The largest page size `listIssues()` requests (Jira's limit when fields are selected). */
export const JIRA_MAX_ISSUE_PAGE_SIZE = 100

/** What each id field must come from, for messages. */
const ID_SOURCES: Record<string, string> = {
  teamId:
    'a Jira project id (PmTeam.id from listTeams(), digits such as "10000") — not the project ' +
    'key such as "ENG" or its name',
  stateId: 'a Jira status id (an issue’s stateId, digits) — not a status name such as "Done"',
  projectId: 'an epic’s id (PmProject.id from listProjects(), digits) — not the epic’s key or name',
  assigneeId:
    'an Atlassian account id (e.g. "5b10a2844c20165700ede21g") — not an email or a display name',
  labelIds: 'Jira labels — strings without spaces such as "bug" (a Jira label is its own id)',
}

/** Where each id field's value must match. */
const ID_FORMATS: Record<string, RegExp> = {
  teamId: NUMERIC_ID,
  stateId: NUMERIC_ID,
  projectId: NUMERIC_ID,
  assigneeId: ACCOUNT_ID,
  labelIds: LABEL,
}

/**
 * Fields callers often send under the wrong name: the right field, plus a
 * note. A hint is shown only where its field is accepted, so it never names
 * an option the call does not have.
 */
const FIELD_HINTS: Record<string, [field: string, note?: string]> = {
  project: ['teamId', 'a Jira project is a PmTeam: pass its id from listTeams()'],
  projectKey: ['teamId', 'the project id from listTeams()'],
  team: ['teamId'],
  teamKey: ['teamId', 'the project id from listTeams()'],
  summary: ['title'],
  name: ['title'],
  body: ['description'],
  content: ['description'],
  state: ['stateId', 'a Jira status id'],
  status: ['stateId', 'a Jira status id'],
  statusId: ['stateId'],
  parent: ['projectId', 'an epic id from listProjects()'],
  parentId: ['projectId', 'an epic id from listProjects()'],
  epic: ['projectId', 'an epic id from listProjects()'],
  epicId: ['projectId'],
  assignee: ['assigneeId'],
  accountId: ['assigneeId'],
  assigneeEmail: ['assigneeId', 'an Atlassian account id'],
  labels: ['labelIds'],
  first: ['limit'],
  maxResults: ['limit'],
  after: ['cursor'],
  nextPageToken: ['cursor'],
  page: ['cursor', 'the previous page’s nextCursor'],
  offset: ['cursor', 'the previous page’s nextCursor'],
  startAt: ['cursor', 'the previous page’s nextCursor'],
}

/** Keys that name the issue type, which is not an input. */
const ISSUE_TYPE_KEYS = ['issuetype', 'issueType', 'issueTypeId', 'type']

/**
 * Renders a value for an error message, shortened.
 * @param value - The value.
 * @returns A short printable form.
 */
export const show = (value: unknown): string => {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch (_error) {
    // Intentional: an unserializable value is described by its type instead.
    text = typeof value
  }
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

/**
 * Whether a value is a Jira numeric id.
 * @param value - The value to test.
 * @returns `true` for a digits-only id.
 */
export const isNumericId = (value: unknown): value is string =>
  typeof value === 'string' && NUMERIC_ID.test(value)

/**
 * Whether a value can address an issue: its numeric id or its key (`ENG-123`).
 * @param value - The value to test.
 * @returns `true` for an issue id or key.
 */
export const isIssueRef = (value: unknown): value is string =>
  typeof value === 'string' && (NUMERIC_ID.test(value) || ISSUE_KEY.test(value))

/**
 * Checks an argument that addresses one issue.
 * @param operation - The provider method, for the message.
 * @param value - The argument.
 * @returns The issue reference.
 * @throws {TypeError} When it is neither an issue id nor a key.
 */
export const issueRef = (operation: string, value: unknown): string => {
  if (!isIssueRef(value)) {
    throw new TypeError(
      `${operation}: the issue must be addressed by its id (PmIssue.id, digits such as ` +
        `"10042") or its key such as "ENG-123"; got ${show(value)}`,
    )
  }
  return value
}

/**
 * Checks one id field.
 * @param operation - The provider method, for the message.
 * @param field - The field name.
 * @param value - The value.
 * @returns The id.
 * @throws {TypeError} When it does not have the field's form.
 */
const idField = (operation: string, field: string, value: unknown): string => {
  const format = ID_FORMATS[field] ?? NUMERIC_ID
  if (typeof value !== 'string' || !format.test(value)) {
    throw new TypeError(
      `${operation}: ${field} must be ${ID_SOURCES[field] ?? 'a Jira id'}; got ${show(value)}`,
    )
  }
  return value
}

/**
 * Rejects keys outside the documented set, naming the right field when the
 * mistake is a common one.
 * @param operation - The provider method, for the message.
 * @param what - The argument's name, for the message.
 * @param input - The caller's object.
 * @param allowed - The documented keys.
 * @throws {TypeError} When a key is not documented.
 */
const onlyKeys = (
  operation: string,
  what: string,
  input: Record<string, unknown>,
  allowed: readonly string[],
): void => {
  for (const key of Object.keys(input)) {
    if (allowed.includes(key)) continue
    const [field, note] = FIELD_HINTS[key] ?? []
    let hint: string
    if (key === 'teamId' && operation === 'updateIssue') {
      hint = 'the owning project cannot be changed through updateIssue()'
    } else if (ISSUE_TYPE_KEYS.includes(key) && allowed.includes('title')) {
      hint =
        'the issue type is not an input: createIssue() uses the project’s "Task" type, or ' +
        'its first standard issue type when it has no "Task"'
    } else if (field && allowed.includes(field)) {
      hint = `use ${field}${note ? ` (${note})` : ''}`
    } else {
      hint = `allowed: ${allowed.join(', ')}`
    }
    throw new TypeError(`${operation}: ${what} has no field "${key}" — ${hint}`)
  }
}

/**
 * Checks that an argument is a plain object.
 * @param operation - The provider method, for the message.
 * @param what - The argument's name.
 * @param value - The argument.
 * @returns The object.
 * @throws {TypeError} When it is not an object.
 */
const objectArg = (operation: string, what: string, value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${operation}: ${what} must be an object; got ${show(value)}`)
  }
  return value as Record<string, unknown>
}

/**
 * Checks a text field that must hold something other than whitespace.
 * @param operation - The provider method, for the message.
 * @param field - The field name.
 * @param value - The value.
 * @returns The text, unchanged.
 * @throws {TypeError} When it is not a non-blank string.
 */
export const nonBlank = (operation: string, field: string, value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${operation}: ${field} must be a non-blank string; got ${show(value)}`)
  }
  return value
}

/** The issue fields both writes share. */
const WRITE_FIELDS = [
  'title',
  'description',
  'priority',
  'stateId',
  'projectId',
  'assigneeId',
  'labelIds',
] as const

/** A checked issue write: the values to send, still in the interface's terms. */
export interface IssueWrite {
  /** The new title. */
  title?: string
  /** The new description; `''` (or blank) clears it. */
  description?: string
  /** The new priority, 0–4. */
  priority?: number
  /** The status to move the issue to. */
  stateId?: string
  /** The epic to put the issue under. */
  projectId?: string
  /** The account to assign. */
  assigneeId?: string
  /** The labels that replace the issue's labels. */
  labelIds?: string[]
}

/**
 * Checks the fields shared by create and update. `undefined` fields are left out.
 * @param operation - The provider method, for the message.
 * @param input - The caller's object (keys already checked).
 * @returns The checked fields.
 * @throws {TypeError} When a field has the wrong form.
 */
const writeFields = (operation: string, input: Record<string, unknown>): IssueWrite => {
  const out: IssueWrite = {}
  if (input.title !== undefined) out.title = nonBlank(operation, 'title', input.title)
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') {
      throw new TypeError(
        `${operation}: description must be a string; got ${show(input.description)}`,
      )
    }
    out.description = input.description
  }
  if (input.priority !== undefined) {
    const priority = input.priority
    if (
      typeof priority !== 'number' ||
      !Number.isInteger(priority) ||
      priority < 0 ||
      priority > 4
    ) {
      throw new TypeError(
        `${operation}: priority must be an integer 0–4 (0 none, 1 urgent, 2 high, 3 medium, ` +
          `4 low); got ${show(priority)}`,
      )
    }
    out.priority = priority
  }
  for (const field of ['stateId', 'projectId', 'assigneeId'] as const) {
    if (input[field] !== undefined) out[field] = idField(operation, field, input[field])
  }
  if (input.labelIds !== undefined) {
    const labelIds = input.labelIds
    if (!Array.isArray(labelIds)) {
      throw new TypeError(`${operation}: labelIds must be an array of ${ID_SOURCES.labelIds}`)
    }
    out.labelIds = labelIds.map((id: unknown) => idField(operation, 'labelIds', id))
  }
  return out
}

/** A checked `createIssue()` input. */
export interface IssueCreate extends IssueWrite {
  /** The Jira project id. */
  teamId: string
  /** The title. */
  title: string
}

/**
 * Checks a `createIssue()` input.
 * @param input - The caller's input.
 * @returns The checked input.
 * @throws {TypeError} When a field is missing, unknown or has the wrong form.
 */
export const toCreateInput = (input: unknown): IssueCreate => {
  const operation = 'createIssue'
  const record = objectArg(operation, 'input', input)
  onlyKeys(operation, 'input', record, ['teamId', ...WRITE_FIELDS])
  return {
    ...writeFields(operation, { ...record, title: undefined }),
    teamId: idField(operation, 'teamId', record.teamId),
    title: nonBlank(operation, 'title', record.title),
  }
}

/**
 * Checks an `updateIssue()` input.
 * @param input - The caller's input.
 * @returns The checked fields (only those present).
 * @throws {TypeError} When a field is unknown or has the wrong form.
 */
export const toUpdateInput = (input: unknown): IssueWrite => {
  const operation = 'updateIssue'
  const record = objectArg(operation, 'input', input)
  onlyKeys(operation, 'input', record, WRITE_FIELDS)
  return writeFields(operation, record)
}

/** The checked form of `listIssues()` options. */
export interface IssueListQuery {
  /** The page size, clamped to 1–100. */
  maxResults: number
  /** The `nextPageToken` to continue from, when given. */
  nextPageToken?: string
  /** A Jira project id filter. */
  teamId?: string
  /** An epic id filter. */
  projectId?: string
  /** An account id filter. */
  assigneeId?: string
}

/**
 * Checks a page size and clamps it to a range.
 * @param operation - The provider method, for the message.
 * @param value - The caller's `limit`.
 * @param max - The largest page size.
 * @param fallback - The size used when `limit` is absent.
 * @returns The page size.
 * @throws {TypeError} When `limit` is not a positive number.
 */
export const pageSize = (
  operation: string,
  value: unknown,
  max: number,
  fallback: number,
): number => {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new TypeError(`${operation}: limit must be a positive number; got ${show(value)}`)
  }
  return Math.min(Math.floor(value), max)
}

/**
 * Checks `listIssues()` options.
 * @param options - The caller's options.
 * @returns The page size, cursor and filters.
 * @throws {TypeError} When an option is unknown or has the wrong form.
 */
export const toIssueListQuery = (options: unknown): IssueListQuery => {
  const operation = 'listIssues'
  if (options === undefined) return { maxResults: JIRA_DEFAULT_ISSUE_PAGE_SIZE }
  const record = objectArg(operation, 'options', options)
  onlyKeys(operation, 'options', record, ['teamId', 'projectId', 'assigneeId', 'limit', 'cursor'])

  const query: IssueListQuery = {
    maxResults: pageSize(
      operation,
      record.limit,
      JIRA_MAX_ISSUE_PAGE_SIZE,
      JIRA_DEFAULT_ISSUE_PAGE_SIZE,
    ),
  }
  for (const field of ['teamId', 'projectId', 'assigneeId'] as const) {
    if (record[field] !== undefined) query[field] = idField(operation, field, record[field])
  }
  if (record.cursor !== undefined) {
    if (typeof record.cursor !== 'string' || record.cursor === '') {
      throw new TypeError(
        `${operation}: cursor must be the previous page's nextCursor; got ${show(record.cursor)}`,
      )
    }
    query.nextPageToken = record.cursor
  }
  return query
}

/**
 * Checks `listProjects()` options.
 * @param options - The caller's options.
 * @returns The most projects to return (`Infinity` for all).
 * @throws {TypeError} When an option is unknown or has the wrong form.
 */
export const toProjectLimit = (options: unknown): number => {
  const operation = 'listProjects'
  if (options === undefined) return Number.POSITIVE_INFINITY
  const record = objectArg(operation, 'options', options)
  onlyKeys(operation, 'options', record, ['limit'])
  return pageSize(operation, record.limit, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY)
}
