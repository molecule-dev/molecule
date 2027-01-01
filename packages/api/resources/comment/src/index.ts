/**
 * Polymorphic threaded comments resource for molecule.dev: attaches to any
 * `(resourceType, resourceId)` with replies, pagination, sequential integer
 * numbers, optional guest posting, and parent-resource access/moderation hooks.
 *
 * **Tables owned: `comments` and `comment_numbers`** (`comment_numbers.commentId`
 * = `comments.id`, declared FK `ON DELETE CASCADE`): one row per comment created
 * through this package, never a mapping table of your own.
 *
 * **First-Read Import & Behavior Table:**
 *
 * | Area | Exact Exports / Contract |
 * | --- | --- |
 * | `/express` router | `@molecule/api-resource-comment/express`: `createCommentRouter`, `CreateCommentRouterOptions` (`allowGuestComments` defaults `false`, `allowedResourceTypes`, `requireAccessPolicy` defaults `false`, `defaultLimit` `20` max `100`, `rateLimit` defaults `true`). |
 * | Root exports | `@molecule/api-resource-comment`: `registerResourceAccessPolicy`, `registerResourceIdResolver`, `registerResourceTypeAlias`, `COMMENT_LIMITS`, `createComment`, `getCommentsByResource`, `updateComment`, `deleteComment` (plus `getReplies`, `getCommentCount`, `getCommentById`, `getCommentByNumber`, `createNumberedComment`). |
 * | Envelopes | Lists and replies (`GET /:resourceType/:resourceId/comments`, `GET /comments/:commentId/replies`, `getCommentsByResource()`, `getReplies()`) return `PaginatedResult<Comment>` (`{ data: Comment[], total, limit, offset }`). `GET /:resourceType/:resourceId/comments/count` returns `{ count: number }`. |
 * | Moderation & auth | `POST` requires auth (`401`) unless `allowGuestComments: true` (guests require `authorName` `1..120` chars, stripped for signed-in users). `DELETE /comments/:commentId` returns `204` for comment author OR parent-resource moderator (`action: 'moderate'`), `403` non-owner/non-moderator, `401` signed out, `404` missing or closed. `PUT /comments/:commentId` returns `200` for comment author only (`403` parent moderator or guest), `401` signed out, `404` missing or closed. |
 * | Limits | `COMMENT_LIMITS`: `bodyMax` `10_000`, `authorNameMax` `120`, `maxDefaultLimit` `100` (enforced by `createCommentSchema` and `updateCommentSchema`). |
 *
 * **HTTP Status Matrix (`createCommentRouter`):**
 *
 * | Status | When returned |
 * | --- | --- |
 * | `400` | Validation failure (`body` not trimmed `1..10_000` chars, guest `authorName` not trimmed `1..120` chars when `allowGuestComments: true`, or invalid/missing/cross-resource `parentId` via `CommentParentError`), missing or invalid `:resourceType` / `:resourceId` (fails `resourceTypePattern` or unlisted in `allowedResourceTypes` on resource-scoped routes), or missing `:commentId`. |
 * | `401` | Unauthenticated `POST /:resourceType/:resourceId/comments` (when `allowGuestComments: false`, the default), `PUT /comments/:commentId`, or `DELETE /comments/:commentId`. |
 * | `403` | Signed-in non-author `PUT /comments/:commentId` (including parent-resource owners/moderators and guest comments), or signed-in non-author and non-moderator `DELETE /comments/:commentId` (parent-resource moderators authorized under `action: 'moderate'` receive `204`; portable `handlers.update` / `handlers.del` collapse unauthorized mutations into `404`). |
 * | `404` | Missing comment (`:commentId` not found), denied/closed/unregistered parent-resource access policy (for example unauthorized access to a draft article or commenting on a draft, avoiding a draft-slug oracle), single-comment route targeting a comment outside `allowedResourceTypes`, or `POST` when `requireAccessPolicy: true` without a registered policy. |
 *
 * ## HTTP Routes & Query Parameters
 *
 * Mounted by `createCommentRouter(options?)` (`@molecule/api-resource-comment/express`) and declared in `routes`:
 *
 * - `POST /:resourceType/:resourceId/comments` (auth required by default; guests allowed when `allowGuestComments: true`): body `{ body, parentId?, authorName? }` (`authorName` required `1..120` chars for guests and stripped for signed-in users). Responds `201` with `Comment`.
 * - `GET /:resourceType/:resourceId/comments` (public unless parent resource access policy restricts it): top-level comments (`parentId: null`). Query params `?limit=` (default `20`; max `100` in `createCommentRouter`, `500` in portable `list` handler), `?offset=` (default `0`), `?order=asc|desc` (default `desc` in `createCommentRouter`). Responds `200` with `{ data: Comment[], total, limit, offset }`.
 * - `GET /:resourceType/:resourceId/comments/count` (same read access check): total comments including replies. Responds `200` with `{ count: number }`.
 * - `GET /comments/:commentId` (same read access check): responds `200` with `Comment` (`404` when missing or parent-unreadable).
 * - `PUT /comments/:commentId` (auth, comment author only; guest comments cannot be edited): body `{ body }`. Responds `200` with updated `Comment` (`401` signed out, `403` non-author including parent-resource owner/moderator or guest comment, `404` missing or parent access closed/denied).
 * - `DELETE /comments/:commentId` (auth, comment author OR parent-resource owner/moderator under registered `action: 'moderate'` policy): responds `204` empty (`401` signed out, `403` signed-in non-owner/non-moderator, `404` missing or parent access closed/denied).
 * - `GET /comments/:commentId/replies` (same read access check): direct replies to `:commentId`. Query params `?limit=` (default `20`; max `100` in `createCommentRouter`, `500` in portable `replies` handler), `?offset=` (default `0`), `?order=asc|desc` (default `asc` in `createCommentRouter`). Responds `200` with `{ data: Comment[], total, limit, offset }`.
 *
 * `Comment` payload: `{ id, number?, resourceType, resourceId, userId, authorName?, author?, parentId, body, editedAt, createdAt, updatedAt }`.
 *
 * ## Compact Contract
 *
 * - **`Comment` fields:** immutable UUID `id`, optional sequential integer `number?: number` (set on create and paginated reads), canonical `(resourceType, resourceId)`, nullable `parentId: string | null` (`null` for top-level comments; same-resource UUID for replies), nullable `userId: string | null` (`null` for guests), optional nullable `authorName?: string | null` (guests only; stripped for signed-in users), optional nullable `author?: CommentAuthor | null` (hydrated when `@molecule/api-resource-user` is loaded), `body: string`, nullable `editedAt: string | null`, `createdAt`, `updatedAt`.
 * - **Pagination envelope (`PaginatedResult<Comment>`):** `GET /:resourceType/:resourceId/comments`, `GET /comments/:commentId/replies`, `getCommentsByResource()`, and `getReplies()` return `{ data: Comment[], total: number, limit: number, offset: number }` (default `limit: 20`, max `100` in `createCommentRouter` / `500` in portable handlers, default `offset: 0`, `order` default `'desc'` on top-level and `'asc'` on replies). Count endpoint returns `{ count: number }`.
 * - **Guest policy (`allowGuestComments`):** defaults to `false` (unauthenticated `POST` returns `401`); pass `allowGuestComments: true` to allow guests with required `authorName` (`1..120` chars). Signed-in users always post under `userId` with client `authorName` stripped.
 * - **Resource access policy and moderation:** parent policies resolve canonical `(resourceType, resourceId)` once (for example `'articles' -> 'article'` and slug -> UUID) and return `404` when denied (failing closed once any policy is registered, or always when `requireAccessPolicy: true`). In `createCommentRouter()`, `PUT /comments/:commentId` requires the authenticated comment author (`200`; returns `403` for other signed-in users including parent-resource owners/moderators and guest comments, `401` signed out, `404` missing or closed/denied); `DELETE /comments/:commentId` allows the comment author OR a parent-resource owner/moderator (`action: 'moderate'`), returning `204` (NOT `403`) for parent-resource owners deleting comments on their own resource, `403` for signed-in non-owners/non-moderators, `401` when signed out, and `404` when missing or parent access is closed/denied.
 *
 * @module
 * @example
 * ```typescript
 * // Quick Start: configure the Express router in api/src/handlers/comments.ts
 * import { createCommentRouter } from '@molecule/api-resource-comment/express'
 *
 * // Mounts POST/GET /:resourceType/:resourceId/comments (+ /count)
 * // and GET/PUT/DELETE /comments/:commentId (+ /replies).
 * // DELETE /comments/:commentId status matrix:
 * // - 204: comment author OR parent-resource owner/moderator (action: 'moderate')
 * // - 403: signed-in non-owner/non-moderator
 * // - 401: signed out; 404: missing comment or parent access closed/denied
 * // PUT /comments/:commentId: 200 comment author only (403 non-author/parent owner/guest)
 * export default createCommentRouter({
 *   allowGuestComments: true, // default is false (401 for unauthenticated POST)
 *   allowedResourceTypes: ['article'],
 * })
 * ```
 *
 * @example
 * ```typescript
 * // Declarative route wiring (for non-Express or custom route tables):
 * import { routes, requestHandlerMap } from '@molecule/api-resource-comment'
 * ```
 *
 * @remarks
 * ### Operation Map
 *
 * Use these exact server-side exports (there are no `CommentRouterOptions`,
 * `setResourceAccessPolicy`, or `ResourceAccessContext` exports in this package):
 *
 * | Layer / Task | Import Path | Exact Exports & Key Types |
 * | --- | --- | --- |
 * | Express HTTP router (server) | `@molecule/api-resource-comment/express` | `createCommentRouter` (`CreateCommentRouterOptions`) |
 * | Portable HTTP handlers & route table (server) | `@molecule/api-resource-comment` | `requestHandlerMap`, `routes` |
 * | Direct backend service CRUD & replies (trusted server) | `@molecule/api-resource-comment` | `createComment` (`CreateCommentInput` -> `NumberedComment`), `createNumberedComment`, `getCommentsByResource` (`PaginationOptions` -> `PaginatedResult<Comment>`), `getCommentById`, `getCommentByNumber`, `updateComment` (`UpdateCommentInput`), `deleteComment`, `getReplies`, `getCommentCount`, `numberComment`, `commentNumbers` |
 * | Parent-resource access policy & authorization hooks (server) | `@molecule/api-resource-comment` | `registerResourceAccessPolicy` (`CommentResourceAccessCheck`, `CommentResourceAccessContext`, `RegisterResourceAccessPolicyOptions`), `unregisterResourceAccessPolicy`, `registerResourceIdResolver`, `registerResourceTypeAlias`, `authorizeCommentResource`, `canAccessCommentResource`, `CommentResourceAccessError`, `CommentParentError` |
 * | Validation schemas & limits (server) | `@molecule/api-resource-comment` | `COMMENT_LIMITS`, `createCommentSchema`, `updateCommentSchema` |
 * | Browser / frontend HTTP calls | App-local generated client (`app/src/resources/comments.ts`) | Generated hooks/functions (`useComments`, `createComment`, `updateComment`, `deleteComment`) created by `mlcl resources`; never import this `@molecule/api-*` package in browser code |
 *
 * ### Behavioral Guarantees
 *
 * - **Express router import and mounting (`@molecule/api-resource-comment/express`):**
 *   import `createCommentRouter` from `@molecule/api-resource-comment/express` so
 *   the root entry stays free of Express runtime imports. Options:
 *   `allowGuestComments` (default `false`), `allowedResourceTypes`,
 *   `resourceTypePattern` (default `/^[a-z][a-z0-9_-]{0,63}$/i`), `defaultLimit`
 *   (integer `1..100`, default `20`), `requireAccessPolicy` (default `false`),
 *   `rateLimit` (default `true`), and `createSchema`/`updateSchema` overrides.
 * - **Authentication and guest policy:** `POST /:resourceType/:resourceId/comments`
 *   requires authentication by default (`401` when signed out). With
 *   `allowGuestComments: true`, guests must send non-empty `authorName` (`1..120`
 *   chars, else `400`); signed-in callers always post under their session `userId`
 *   and any client `authorName` is stripped. `PUT /comments/:commentId` requires the
 *   authenticated comment author (guest comments cannot be edited). `DELETE
 *   /comments/:commentId` requires either the comment author or an authorized
 *   parent-resource moderator.
 * - **IDs vs slugs and sequential numbers:** comments are stored by immutable UUID
 *   `comments.id` and numbered sequentially in `comment_numbers` (`comment.number`,
 *   readable via `getCommentByNumber(n)`). When a parent resource registers a
 *   canonical ID resolver or type alias (for example `@molecule/api-resource-article`
 *   mapping `'articles' -> 'article'` and slug -> UUID), each request resolves to
 *   canonical `(resourceType, resourceId)` once before authorization and storage.
 * - **Query parameters:** `GET /:resourceType/:resourceId/comments` and
 *   `GET /comments/:commentId/replies` accept `?limit=` (default `20`, max `100` in
 *   `createCommentRouter`, `500` in portable handlers), `?offset=` (default `0`), and
 *   `?order=asc|desc` (default `desc` on top-level comments, `asc` on replies).
 * - **Exact response shapes:**
 *   - `GET /:resourceType/:resourceId/comments` and `GET /comments/:commentId/replies` return `{ data: Comment[], total, limit, offset }`.
 *   - `GET /:resourceType/:resourceId/comments/count` returns `{ count: number }` (includes replies).
 *   - `POST` returns `201` with `Comment`; `GET`/`PUT /comments/:commentId` return `200` with `Comment`; `DELETE /comments/:commentId` returns `204` empty.
 * - **Router, limits & access policy:** `@molecule/api-resource-comment/express`
 *   exports `createCommentRouter` (`allowGuestComments` defaults `false` / `401`,
 *   `allowedResourceTypes`); root exports `registerResourceAccessPolicy`,
 *   `registerResourceIdResolver`, `registerResourceTypeAlias`, and `COMMENT_LIMITS`
 *   (`bodyMax: 10_000`, `authorNameMax: 120`, `maxDefaultLimit: 100`).
 * - **HTTP error statuses and access policy:** `400` validation (`body` `1..10_000`
 *   chars, guest `authorName` `1..120` chars, invalid/cross-resource `parentId`, or
 *   invalid `:resourceType` / `:resourceId`), `401` signed out, `403` signed-in
 *   non-author `PUT` (including parent moderator/guest) or non-author/non-moderator
 *   `DELETE` (parent moderators under `action: 'moderate'` get `204`), `404` missing
 *   comment or denied/closed parent policy (no draft-slug oracle). Once ANY policy is
 *   registered in the process, unregistered resource types fail closed with `404`
 *   unless a `'*'` wildcard policy permits them; set `requireAccessPolicy: true` to
 *   fail closed even when zero policies are registered.
 *
 * - **Express router factory (`@molecule/api-resource-comment/express`):**
 *   Import `createCommentRouter` from the dedicated `/express` subpath so the root
 *   `@molecule/api-resource-comment` entry point stays free of runtime Express imports.
 *   `createCommentRouter(options?)` builds a complete Express `Router` with write-route
 *   rate limiting (`rateLimit`: default `true`, using `'comment:create'` on POST and
 *   `'comment:mutate'` on PUT/DELETE, or pass `false` or a custom `RequestHandler`),
 *   polymorphic resource validation (`resourceTypePattern`: default `/^[a-z][a-z0-9_-]{0,63}$/i`,
 *   optional `allowedResourceTypes` explicit allowlist), optional `createSchema`/`updateSchema`
 *   overrides (with mandatory storage and security invariants always enforced after custom
 *   parsing), configurable `defaultLimit` (integer `1..100`, default `20`, throwing `RangeError`
 *   if invalid), optional `requireAccessPolicy` (set `true` to fail closed with `404` even when
 *   zero policies are registered), same-resource parent verification on threaded replies
 *   (`CommentParentError` mapped to `400`), sequential numbering, counts, and comment-author
 *   plus parent-owner moderation.
 * - **Validation limits (`COMMENT_LIMITS`, `createCommentSchema`, `updateCommentSchema`):**
 *   `body` is trimmed and must be `1..10_000` characters (`COMMENT_LIMITS.bodyMax`).
 *   `parentId` is an optional UUID for threaded replies and must reference an existing
 *   comment on the exact same `resourceType` and canonical `resourceId`. `authorName` is
 *   optional, trimmed, and `1..120` characters (`COMMENT_LIMITS.authorNameMax`).
 * - **Guest comments (`allowGuestComments`) and `authorName` requirement:**
 *   In `createCommentRouter(options?)` and the scaffolded router (`api/src/handlers/comments.ts`),
 *   `allowGuestComments` defaults to `false` (unauthenticated `POST` returns `401`).
 *   Pass `allowGuestComments: true` on public sites to allow rate-limited guest
 *   comments; unauthenticated callers must supply a non-empty `authorName` (1 to 120
 *   chars), or the route returns `400` (`comment.error.validationFailed`). Signed-in
 *   callers always post under their session `userId` and any client `authorName` is
 *   stripped before validation and ignored to prevent spoofing or false rejections. Calling
 *   `createComment(resourceType, resourceId, null, data)` directly enforces the same rule
 *   and throws when `data.authorName` is blank or exceeds `COMMENT_LIMITS.authorNameMax`.
 *   The package's built-in `requestHandlerMap.create` always requires an authenticated
 *   session (`401`).
 * - **List signature and paginated return shape (`getCommentsByResource`, `getReplies`):**
 *   `getCommentsByResource(resourceType, resourceId, { limit?, offset?, order? })`
 *   returns top-level comments (`parentId: null`) as
 *   `PaginatedResult<Comment>` = `{ data: Comment[], total, limit, offset }`
 *   (defaults: `limit = 20`, `offset = 0`, `order = 'desc'` newest first; built-in
 *   HTTP `list`/`replies` handlers cap `limit` at `500`).
 *   `getReplies(commentId, { limit?, offset?, order? })` returns the same envelope
 *   defaulting to `order = 'asc'` (oldest first). Each `Comment` has
 *   `{ id, number?, resourceType, resourceId, userId, authorName?, author?, parentId, body, editedAt, createdAt, updatedAt }`.
 *   Read rows off `result.data` on the server; on the client, pass the full
 *   `HttpResponse` to `unwrapList(res)` from `@molecule/app-http` (treating the
 *   response as a bare array or reading `res.data` alone yields an empty list).
 *   `getCommentCount(resourceType, resourceId)` returns the total count including replies
 *   (`GET /:resourceType/:resourceId/comments/count` responds `{ count }`).
 * - **A scaffold that lists this package already has these tables:** its `__setup__` SQL is
 *   copied into the app at create time and replayed on every boot, so do not copy it into
 *   `api/migrations/` yourself; only a package added after the scaffold needs that.
 *   Both SQL files this package ships (`src/__setup__/comments.sql` and
 *   `src/__setup__/comment_numbers.sql`) must exist in the target database before use
 *   (scaffolded apps apply both automatically; existing apps must apply both first).
 * - **Integer comment ids (every comment is numbered by default):** `createComment()`
 *   writes the comment and its sequential `number` (1, 2, 3, ...) together and returns both;
 *   `createNumberedComment()` is the same create under the name an integer-id API reads best.
 *   Paginated comments and replies also carry that stable `number`. Never derive an
 *   identity from the page index: sorting, pagination and deletion change positions.
 *   For an API whose clients address a comment by a stable integer,
 *   return `number` as the id and read it back with
 *   `getCommentByNumber(n)`: never hand-build an id from the UUID, and never read a missing
 *   `commentNumbers(ids)` entry as `0` (a row inserted without `createComment()` has no number;
 *   `numberComment(id)` gives it one). Never build your own id-mapping table.
 * - **Parent-resource visibility, canonical IDs, and policy behavior.** `list`, `read`,
 *   `replies`, `count`, and `create` evaluate policies registered via
 *   `registerResourceAccessPolicy(resourceType, check, { resolveResourceId })` (or `'*'` as a
 *   wildcard fallback). When a `resolveResourceId` hook or resource type alias (such as
 *   `'articles' -> 'article'` registered by `@molecule/api-resource-article`) is active,
 *   requests resolve to their canonical `(resourceType, resourceId)` ONCE per operation and
 *   pass that exact resolved identity from authorization directly into reads, counts, and writes.
 *   Custom access policies preserve any already-registered canonical ID resolver unless they
 *   explicitly supply their own or pass `{ resolveResourceId: null }`.
 *   When denied, handlers return `404`, and `createComment` runs ID resolution, access checks,
 *   parent-comment matching, and insertion atomically inside a database transaction (when
 *   supported by the bonded pool).
 *   Policy defaults are explicit: when zero policies are registered in the process, requests
 *   are open unless `createCommentRouter({ requireAccessPolicy: true })` is set (which fails
 *   closed with `404` even on an empty policy registry). Once any policy is registered in the
 *   process, any unregistered resource type fails closed with `404` unless a `'*'` wildcard
 *   policy explicitly allows it. For private resources, register policies explicitly at startup
 *   before serving traffic (for example via `createArticleRouter()`, `createArticleHandlers()`,
 *   `registerArticleResourceAccess()`, or
 *   `registerResourceAccessPolicy('my-type', ({ resourceId, action, viewerId }) => ...)`).
 * - **Authorization for updates and deletions:**
 *   Updates (`PUT /comments/:commentId`, `updateComment`) require an authenticated
 *   comment author (`existing.userId !== null && existing.userId === userId`; guest
 *   comments cannot be edited). Deletions (`DELETE /comments/:commentId`,
 *   `deleteComment(commentId, userId)`) require an authenticated caller and succeed
 *   for EITHER the comment author (`existing.userId === userId`) OR the parent
 *   resource author/moderator authorized via `registerResourceAccessPolicy` with
 *   `action: 'moderate'` (for example, `@molecule/api-resource-article` authorizes
 *   an article's author to delete any comment, including guest comments, on their
 *   own article). The scaffolded `DELETE` route returns `401` when signed out,
 *   `404` when missing or parent-unreadable, `403` when neither comment author nor
 *   parent moderator, and `204` on success.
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
 * Integration checklist (drive the real UI against the live preview with no mocks,
 * adapt each item to this app's actual screens/flows, and check every box off one
 * by one; a box you can't check is an integration bug to fix, not a skip):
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
