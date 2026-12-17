/**
 * Project management core interface for molecule.dev.
 *
 * Defines the standard interface for issue-tracker providers (Linear, …):
 * teams, projects, issues and comments. File bug reports or feedback from
 * your app as issues, sync tasks, or post status updates as comments. Bond a
 * concrete provider such as `@molecule/api-project-management-linear` with
 * `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   addComment,
 *   createIssue,
 *   getIssue,
 *   listIssues,
 *   listTeams,
 *   setProvider,
 *   updateIssue,
 * } from '@molecule/api-project-management'
 * import { provider } from '@molecule/api-project-management-linear'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Ids come from the provider: look the team up once and keep its id.
 * const teams = await listTeams()
 * const team = teams.find((t) => t.key === 'ENG')
 * if (!team) throw new Error('No ENG team')
 *
 * // File an issue. teamId is the team's ID, never its key or name.
 * const issue = await createIssue({
 *   teamId: team.id,
 *   title: 'Checkout button does nothing on Safari',
 *   description: 'Steps to reproduce:\n1. …',
 *   priority: 2, // 1 urgent, 2 high, 3 medium, 4 low, 0 none
 * })
 * console.log(issue.identifier, issue.url) // e.g. ENG-123
 *
 * // Store issue.id (stable); show issue.identifier (can change).
 * await addComment(issue.id, 'Reproduced on Safari 19.')
 * await updateIssue(issue.id, { priority: 1 })
 *
 * // A missing issue is null, not an error.
 * const found = await getIssue(issue.id)
 *
 * // Page through a team's issues, newest first.
 * let cursor: string | undefined
 * do {
 *   const page = await listIssues({ teamId: team.id, limit: 50, cursor })
 *   for (const item of page.issues) console.log(item.identifier, item.title, item.state)
 *   cursor = page.nextCursor
 * } while (cursor)
 * ```
 * @remarks
 * - **SERVER-ONLY.** The provider authenticates with a secret API key; call
 *   it from your API, never from client code. When users file issues through
 *   your app, decide the team and fields on the server — never let a client
 *   pick an arbitrary `teamId`, `assigneeId` or issue id to write to.
 * - **Ids are the provider's strings, never names.** `teamId`, `stateId`,
 *   `projectId`, `assigneeId` and `labelIds` take ids returned by the
 *   provider (`listTeams()`, `listProjects()`, an issue's `stateId`, …); a
 *   team key (`ENG`), a state name (`'Done'`) or an email is rejected.
 * - **`issue.labels` are label NAMES** for display; writes take `labelIds`.
 *   `issue.state` is the state's name for display; `issue.stateId` is its id.
 * - **Store `issue.id`, show `issue.identifier`.** The identifier
 *   (`ENG-123`) changes when an issue moves to another team; the id never
 *   does.
 * - **Priority is an integer 0–4: lower is more urgent**, except `0`, which
 *   means no priority (`1` urgent, `2` high, `3` medium, `4` low).
 * - **`updateIssue()` writes only the fields present.** `labelIds` replaces
 *   the label set with exactly that list (`[]` clears it). The owning team
 *   cannot be changed through this interface.
 * - **Not found is `null`, failure throws.** `getIssue()` resolves `null` for
 *   a missing issue; `deleteIssue()` resolves when the issue is gone, even if
 *   it never existed. `updateIssue()` and `addComment()` on a missing issue
 *   throw. Everything throws when the provider gives no usable answer (not
 *   configured, unreachable, rate limited, rejected). When filing issues is a
 *   side effect of a user action (a bug report form), catch and log the
 *   failure so a tracker outage never fails the user's request.
 * - **Paging:** pass `nextCursor` back as `cursor` until it is absent. It is
 *   opaque — never build one. Keep the same filters between pages.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
