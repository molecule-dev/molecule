/**
 * Input checks run before any request, so a wrong argument fails with a
 * message naming the fix instead of Linear's generic argument error.
 *
 * @module
 */

/** A Linear entity id: a UUID. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A Linear issue identifier: the team key, a dash and the issue number (`ENG-123`). */
const ISSUE_IDENTIFIER = /^[A-Za-z0-9_]{1,20}-\d{1,10}$/

/** The default page size of `listIssues()`. */
export const LINEAR_DEFAULT_ISSUE_PAGE_SIZE = 50

/** The largest page size `listIssues()` requests (keeps a page within Linear's complexity limit). */
export const LINEAR_MAX_ISSUE_PAGE_SIZE = 100

/** What each id field must come from, for messages. */
const ID_SOURCES: Record<string, string> = {
  teamId: 'a team id (PmTeam.id from listTeams()) — not the team key such as "ENG" or its name',
  stateId:
    'a workflow state id (an issue’s stateId) of the same team — not a state name such as "Done"',
  projectId: 'a project id (PmProject.id from listProjects()) — not the project name',
  assigneeId: 'a Linear user id — not an email or a display name',
  labelIds: 'label ids — not label names such as "Bug" (issue.labels holds names, for display)',
}

/**
 * Fields callers often send under the wrong name: the right field, plus a
 * note. A hint is shown only where its field is accepted, so it never names
 * an option the call does not have.
 */
const FIELD_HINTS: Record<string, [field: string, note?: string]> = {
  team: ['teamId'],
  teamKey: ['teamId', 'the team id from listTeams()'],
  state: ['stateId', 'a workflow state id'],
  status: ['stateId', 'a workflow state id'],
  stateName: ['stateId', 'a workflow state id'],
  project: ['projectId'],
  assignee: ['assigneeId'],
  assigneeEmail: ['assigneeId', 'a Linear user id'],
  labels: ['labelIds', 'label ids'],
  body: ['description'],
  content: ['description'],
  name: ['title'],
  first: ['limit'],
  after: ['cursor'],
  page: ['cursor', 'the previous page’s nextCursor'],
  offset: ['cursor', 'the previous page’s nextCursor'],
}

/**
 * Renders a value for an error message, shortened.
 * @param value - The value.
 * @returns A short printable form.
 */
const show = (value: unknown): string => {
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
 * Whether a value is a Linear entity id (a UUID).
 * @param value - The value to test.
 * @returns `true` for a UUID string.
 */
export const isLinearId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value)

/**
 * Whether a value can address an issue: its UUID or its identifier (`ENG-123`).
 * @param value - The value to test.
 * @returns `true` for an issue UUID or identifier.
 */
export const isIssueRef = (value: unknown): value is string =>
  typeof value === 'string' && (UUID.test(value) || ISSUE_IDENTIFIER.test(value))

/**
 * Checks an argument that addresses one issue.
 * @param operation - The provider method, for the message.
 * @param value - The argument.
 * @returns The issue reference.
 * @throws {TypeError} When it is neither an issue UUID nor an identifier.
 */
export const issueRef = (operation: string, value: unknown): string => {
  if (!isIssueRef(value)) {
    throw new TypeError(
      `${operation}: the issue must be addressed by its id (PmIssue.id, a UUID) or its ` +
        `identifier such as "ENG-123"; got ${show(value)}`,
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
 * @throws {TypeError} When it is not a Linear id.
 */
const idField = (operation: string, field: string, value: unknown): string => {
  if (!isLinearId(value)) {
    throw new TypeError(
      `${operation}: ${field} must be ${ID_SOURCES[field] ?? 'a Linear id (a UUID)'}; got ${show(value)}`,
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
    const hint =
      key === 'teamId' && operation === 'updateIssue'
        ? 'the owning team cannot be changed through updateIssue()'
        : field && allowed.includes(field)
          ? `use ${field}${note ? ` (${note})` : ''}`
          : `allowed: ${allowed.join(', ')}`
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

/**
 * Checks and converts the fields shared by create and update into Linear's
 * input object. `undefined` fields are left out.
 * @param operation - The provider method, for the message.
 * @param input - The caller's object (keys already checked).
 * @returns The Linear input fields.
 * @throws {TypeError} When a field has the wrong form.
 */
const writeFields = (
  operation: string,
  input: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  if (input.title !== undefined) out.title = nonBlank(operation, 'title', input.title)
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') {
      throw new TypeError(
        `${operation}: description must be a Markdown string; got ${show(input.description)}`,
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

/**
 * Checks a `createIssue()` input and converts it to Linear's `IssueCreateInput`.
 * @param input - The caller's input.
 * @returns The Linear input.
 * @throws {TypeError} When a field is missing, unknown or has the wrong form.
 */
export const toCreateInput = (input: unknown): Record<string, unknown> => {
  const operation = 'createIssue'
  const record = objectArg(operation, 'input', input)
  onlyKeys(operation, 'input', record, ['teamId', ...WRITE_FIELDS])
  return {
    teamId: idField(operation, 'teamId', record.teamId),
    title: nonBlank(operation, 'title', record.title),
    ...writeFields(operation, { ...record, title: undefined }),
  }
}

/**
 * Checks an `updateIssue()` input and converts it to Linear's `IssueUpdateInput`.
 * @param input - The caller's input.
 * @returns The Linear input (only the fields present).
 * @throws {TypeError} When a field is unknown or has the wrong form.
 */
export const toUpdateInput = (input: unknown): Record<string, unknown> => {
  const operation = 'updateIssue'
  const record = objectArg(operation, 'input', input)
  onlyKeys(operation, 'input', record, WRITE_FIELDS)
  return writeFields(operation, record)
}

/** The checked form of `listIssues()` options. */
export interface IssueListQuery {
  /** The page size, clamped to 1–100. */
  first: number
  /** The cursor to continue after, when given. */
  after?: string
  /** Linear's `IssueFilter`, when any filter was given. */
  filter?: Record<string, unknown>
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
 * Checks `listIssues()` options and converts them to Linear's variables.
 * @param options - The caller's options.
 * @returns The page size, cursor and filter.
 * @throws {TypeError} When an option is unknown or has the wrong form.
 */
export const toIssueListQuery = (options: unknown): IssueListQuery => {
  const operation = 'listIssues'
  if (options === undefined) return { first: LINEAR_DEFAULT_ISSUE_PAGE_SIZE }
  const record = objectArg(operation, 'options', options)
  onlyKeys(operation, 'options', record, ['teamId', 'projectId', 'assigneeId', 'limit', 'cursor'])

  const filter: Record<string, unknown> = {}
  if (record.teamId !== undefined) {
    filter.team = { id: { eq: idField(operation, 'teamId', record.teamId) } }
  }
  if (record.projectId !== undefined) {
    filter.project = { id: { eq: idField(operation, 'projectId', record.projectId) } }
  }
  if (record.assigneeId !== undefined) {
    filter.assignee = { id: { eq: idField(operation, 'assigneeId', record.assigneeId) } }
  }

  const query: IssueListQuery = {
    first: pageSize(
      operation,
      record.limit,
      LINEAR_MAX_ISSUE_PAGE_SIZE,
      LINEAR_DEFAULT_ISSUE_PAGE_SIZE,
    ),
  }
  if (record.cursor !== undefined) {
    if (typeof record.cursor !== 'string' || record.cursor === '') {
      throw new TypeError(
        `${operation}: cursor must be the previous page's nextCursor; got ${show(record.cursor)}`,
      )
    }
    query.after = record.cursor
  }
  if (Object.keys(filter).length > 0) query.filter = filter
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
