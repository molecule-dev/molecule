/**
 * Type definitions for the project management core interface.
 *
 * @module
 */

/**
 * A team: the unit that owns issues and their workflow states (Linear: a
 * team such as "Engineering" with key `ENG`).
 */
export interface PmTeam {
  /** The provider's stable id. Pass it as `CreateIssueInput.teamId` and `ListIssuesOptions.teamId`. */
  id: string
  /**
   * The short key shown as the prefix of issue identifiers (`ENG` in
   * `ENG-123`). A display value — never pass it where an id is expected.
   */
  key: string
  /** The team's display name. */
  name: string
}

/** A project: a group of issues working toward one deliverable. */
export interface PmProject {
  /** The provider's stable id. Pass it as `projectId`. */
  id: string
  /** The project's display name. */
  name: string
  /** A short summary of the project, when it has one. */
  description?: string
  /** The project's current status as the provider names it (Linear: e.g. `'In Progress'`). */
  state?: string
  /** A link that opens the project in the provider's UI. */
  url?: string
}

/** An issue (ticket, task) as stored by the provider. */
export interface PmIssue {
  /** The provider's stable id. Store this one: it never changes. */
  id: string
  /**
   * The human-readable identifier (Linear: `ENG-123`). It can change when
   * the issue moves to another team — show it, but store `id`.
   */
  identifier: string
  /** The issue title. */
  title: string
  /** The issue body as Markdown, when it has one. */
  description?: string
  /**
   * The priority: `0` none, `1` urgent, `2` high, `3` medium (normal), `4` low.
   * Note that a LOWER number is MORE urgent, except `0`, which means unset.
   */
  priority?: number
  /** The name of the issue's workflow state (e.g. `'Todo'`, `'In Progress'`, `'Done'`), for display. */
  state?: string
  /** The id of the issue's workflow state. Pass a state id (never the name) as `stateId`. */
  stateId?: string
  /** The id of the team that owns the issue. */
  teamId?: string
  /** The id of the issue's project, when it belongs to one. */
  projectId?: string
  /** The id of the assigned user, when assigned. */
  assigneeId?: string
  /**
   * The NAMES of the issue's labels, for display. Writes take label IDS
   * (`labelIds`), never these names.
   */
  labels?: string[]
  /** A link that opens the issue in the provider's UI. */
  url?: string
  /** When the issue was created, as an ISO 8601 timestamp. */
  createdAt?: string
  /** When the issue was last updated, as an ISO 8601 timestamp. */
  updatedAt?: string
}

/** The fields of a new issue. */
export interface CreateIssueInput {
  /** The id of the team that will own the issue — a `PmTeam.id` from `listTeams()`, not its key. */
  teamId: string
  /** The issue title. Required and non-blank. */
  title: string
  /** The issue body as Markdown. */
  description?: string
  /** The priority, an integer: `0` none, `1` urgent, `2` high, `3` medium, `4` low. */
  priority?: number
  /** The id of a workflow state of the same team; omit it for the team's default state. */
  stateId?: string
  /** The id of a project that includes the team. */
  projectId?: string
  /** The id of the user to assign. */
  assigneeId?: string
  /** The ids of labels available to the team. */
  labelIds?: string[]
}

/**
 * The fields to change on an issue. An omitted field keeps its value;
 * `labelIds` REPLACES the issue's labels with exactly that list (`[]`
 * removes them all). The owning team cannot be changed here.
 */
export type UpdateIssueInput = Partial<Omit<CreateIssueInput, 'teamId'>>

/** Filters and paging for {@link ProjectManagementProvider.listIssues}. */
export interface ListIssuesOptions {
  /** Only issues owned by this team (a `PmTeam.id`). */
  teamId?: string
  /** Only issues in this project (a `PmProject.id`). */
  projectId?: string
  /** Only issues assigned to this user id. */
  assigneeId?: string
  /** The page size. Providers clamp it to their own range. */
  limit?: number
  /** The `nextCursor` of the previous page. Opaque: never build one. */
  cursor?: string
}

/** One page of issues. */
export interface PmIssuePage {
  /** The issues on this page. */
  issues: PmIssue[]
  /** Pass this back as `cursor` for the next page; absent on the last page. */
  nextCursor?: string
}

/**
 * The interface every project management bond implements.
 *
 * Not found and failure are kept apart: `getIssue()` resolves `null` for an
 * issue that does not exist, while every method throws when the provider gives
 * no usable answer (not configured, unreachable, rate limited, rejected).
 */
export interface ProjectManagementProvider {
  /** The provider's name (e.g. `'linear'`). */
  readonly name: string

  /**
   * Lists every team the credentials can access.
   *
   * @returns All accessible teams.
   */
  listTeams(): Promise<PmTeam[]>

  /**
   * Lists projects the credentials can access.
   *
   * @param options - `limit`: the most projects to return.
   * @returns The projects.
   */
  listProjects(options?: { limit?: number }): Promise<PmProject[]>

  /**
   * Creates an issue.
   *
   * @param input - The new issue's fields; `teamId` and `title` are required.
   * @returns The created issue, with its id and identifier.
   */
  createIssue(input: CreateIssueInput): Promise<PmIssue>

  /**
   * Reads one issue.
   *
   * @param id - The issue's id (providers may also accept its identifier, e.g. `ENG-123`).
   * @returns The issue, or `null` when no accessible issue has that id.
   */
  getIssue(id: string): Promise<PmIssue | null>

  /**
   * Changes an issue. Only the fields present are written.
   *
   * @param id - The issue's id.
   * @param input - The fields to change.
   * @returns The issue after the update.
   */
  updateIssue(id: string, input: UpdateIssueInput): Promise<PmIssue>

  /**
   * Deletes an issue. Resolves once the issue is gone, including when it
   * never existed.
   *
   * @param id - The issue's id.
   */
  deleteIssue(id: string): Promise<void>

  /**
   * Lists issues, newest first, one page at a time.
   *
   * @param options - Team / project / assignee filters and paging.
   * @returns One page, with `nextCursor` when more remain.
   */
  listIssues(options?: ListIssuesOptions): Promise<PmIssuePage>

  /**
   * Adds a comment to an issue.
   *
   * @param issueId - The issue's id.
   * @param body - The comment text as Markdown; non-blank.
   * @returns The created comment's id and body.
   */
  addComment(issueId: string, body: string): Promise<{ id: string; body: string }>
}
