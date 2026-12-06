/**
 * Threaded comments resource for molecule.dev.
 *
 * Polymorphic comments that attach to any resource type. Supports threaded
 * replies, pagination, and ownership-based authorization.
 *
 * **Tables this package owns: `comments` and `comment_numbers`.** A comment row is found by its
 * `comments.id` (a UUID); `comment_numbers` gives it the sequential integer many clients address it
 * by, and the join between the two is `comment_numbers.commentId` = `comments.id` (declared FK,
 * `ON DELETE CASCADE`) — one row per comment created through this package, never a mapping table
 * of your own.
 *
 * @module
 * @example
 * ```typescript
 * import { routes, requestHandlerMap } from '@molecule/api-resource-comment'
 *
 * // Wire routes into your Express app via mlcl inject
 * // POST   /:resourceType/:resourceId/comments
 * // GET    /:resourceType/:resourceId/comments
 * // GET    /comments/:commentId
 * // PUT    /comments/:commentId
 * // DELETE /comments/:commentId
 * // GET    /comments/:commentId/replies
 * // GET    /:resourceType/:resourceId/comments/count — cheap badge counts
 * ```
 *
 * @remarks
 * - **List endpoints return a PAGINATED envelope** `{ data, total, limit, offset }`, not a
 *   bare array — read the rows off `result.data` (server). On the client, `unwrapList(res)`
 *   from `@molecule/app-http` normalizes this envelope (pass it the whole HttpResponse), so
 *   the rows come back; reading the response as a bare array — or `res.data` alone (which is
 *   the envelope) — yields an EMPTY list.
 * - **A scaffold that lists this package already has these tables** — its `__setup__` SQL is
 *   copied into the app at create time and replayed on every boot, so do not copy it into
 *   `api/migrations/` yourself; only a package added after the scaffold needs that.
 *   Both SQL files this package ships — `src/__setup__/comments.sql` and
 *   `src/__setup__/comment_numbers.sql` — must exist in the target database before use
 *   (scaffolded apps apply both automatically; existing apps must apply both first).
 * - **Integer comment ids — every comment is numbered by default.** `createComment()`
 *   writes the comment and its sequential `number` (1, 2, 3, …) together and returns both;
 *   `createNumberedComment()` is the same create under the name an integer-id API reads best.
 *   Paginated comments and replies also carry that stable `number`. Never derive an
 *   identity from the page index: sorting, pagination and deletion change positions.
 *   For an API whose clients address a comment by a stable integer,
 *   return `number` as the id and read it back with
 *   `getCommentByNumber(n)` — never hand-build an id from the UUID, and never read a missing
 *   `commentNumbers(ids)` entry as `0` (a row inserted without `createComment()` has no number;
 *   `numberComment(id)` gives it one). Never build your own id-mapping table.
 * - **Parent-resource visibility and publication policies.** `list`, `read`,
 *   `replies`, `count`, and `create` enforce any policy registered via
 *   `registerResourceAccessPolicy(resourceType, check)` (or `'*'` as a fallback).
 *   When denied, handlers return `404` and `createComment` runs the access check
 *   and insert atomically inside a database transaction (when supported by the
 *   bonded pool) to prevent check-then-write races. Sibling resources such as
 *   `@molecule/api-resource-article` register their visibility rules automatically
 *   on import (rejecting comments on unpublished drafts and hiding draft comments
 *   from non-authors). For your own private resources, call
 *   `registerResourceAccessPolicy('my-type', ({ resourceId, action, viewerId }) => …)`
 *   at startup. When no policy is registered for a type, reads remain public.
 * - **The author is always the session user; parent owners can moderate.**
 *   Update/delete require `authenticate`; create ignores any client-supplied
 *   author id for signed-in callers; update requires comment ownership, and
 *   delete permits either the comment author or a parent-resource moderator
 *   authorized by `registerResourceAccessPolicy` (`action: 'moderate'`, which
 *   also covers deleting guest comments). Keep those properties in any custom path.
 * - **The parent is polymorphic and unverified** (no FK on
 *   `resourceType`/`resourceId`): validate that the target exists in your domain
 *   code if orphaned threads matter, and reuse the same canonical type slugs as
 *   your other polymorphic resources (bookmarks, activity feed).
 * - **Clean up threads when an account or its articles are deleted.** After the parent and
 *   comment tables exist, copy `sql/<dialect>/user.sql` and, for apps with articles,
 *   `sql/<dialect>/article.sql` from this package into new numbered app migrations.
 *   Use `sqlite` for SQLite or D1, `postgresql` for PostgreSQL 14+ or PGlite, and `mysql`
 *   for MySQL 8.4. On MySQL, also copy `sql/mysql/user-article-cascade.sql` **only when**
 *   `articles.authorId` references `users.id ON DELETE CASCADE`. Apply these files with
 *   the app's migration runner before serving traffic (`wrangler d1 migrations apply` on D1).
 *   The triggers remove threads for the deleted parent, including replies and numbers,
 *   in the same transaction. The user hook also clears any surviving comment's reference
 *   to its deleted author. Each file assumes `resourceId` stores the parent's ID and
 *   `resourceType` is `user` / `users` or `article` / `articles`. For a custom type,
 *   table or parent key (such as an article slug), adapt the predicate to the values
 *   your app stores before applying the migration.
 * - **Client: address the thread with an identifier the page already has, not with the
 *   loaded parent.** List and post with `/:resourceType/:resourceId/comments`, using the
 *   parent identifier from the route when it is the one this API expects; when the route
 *   carries something else (a slug where the API needs an id), resolve the id first and keep
 *   the comment controls visibly disabled until it is known. Edit and delete a comment by its
 *   own id (`PUT`/`DELETE /comments/:commentId`). A submit handler that starts with
 *   `if (!parent) return` does nothing when the user submits before the parent finishes
 *   loading: no request, no error, the text still in the box. Never let a click silently do
 *   nothing.
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
 * - [ ] Posting a comment on a commentable resource shows it in the thread
 *   immediately and it persists across a full reload.
 * - [ ] Replying to a comment renders the reply nested under its parent.
 * - [ ] The author can edit their own comment and the updated text persists;
 *   a DIFFERENT signed-in user gets no edit/delete controls on it and a
 *   direct attempt is denied.
 * - [ ] Deleting an own comment removes it per the app's policy (gone or
 *   tombstone) and stays removed after reload.
 * - [ ] A long thread paginates ("load more" fetches older comments) without
 *   duplicating or dropping entries.
 * - [ ] A resource with no comments shows a readable empty state.
 */

export * from './authorizers/index.js'
export * from './browser-guard.js'
export * from './handlers/index.js'
export * from './numbers.js'
export * from './requestHandlerMap.js'
export * from './routes.js'
export * from './service.js'
export * from './types.js'
export * from './validation.js'
