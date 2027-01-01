/**
 * Polymorphic threaded comments resource for molecule.dev: attaches to any
 * `(resourceType, resourceId)` with replies, pagination, sequential integer
 * numbers, optional guest posting, and parent-resource access/moderation hooks.
 *
 * Owns two tables (`comments` and `comment_numbers`, joined by
 * `comment_numbers.commentId` = `comments.id` with `ON DELETE CASCADE`): never
 * create a separate ID-mapping table. Import `createCommentRouter` from
 * `@molecule/api-resource-comment/express` and services, policies, limits, and
 * portable routes from `@molecule/api-resource-comment`.
 *
 * @module
 * @example
 * ```typescript
 * // Configure the Express router in api/src/handlers/comments.ts
 * import { createCommentRouter } from '@molecule/api-resource-comment/express'
 *
 * // Mounts POST/GET /:resourceType/:resourceId/comments (+ /count)
 * // and GET/PUT/DELETE /comments/:commentId (+ /replies).
 * export default createCommentRouter({
 *   allowGuestComments: true, // defaults to false (401 on unauthenticated POST)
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
 * ### Behavioral Guarantees
 *
 * - **HTTP status precedence (`createCommentRouter`):**
 *   - `POST /:resourceType/:resourceId/comments`: `401` (unauthenticated when `allowGuestComments` is `false`) -> `400` (invalid `:resourceType` or unlisted in `allowedResourceTypes`, checked BEFORE access policy) -> `400` (body/guest `authorName` validation) -> `404` (denied/closed/unregistered parent access policy) -> `400` (invalid/cross-resource `parentId`) -> `201` with `Comment`.
 *   - `GET /:resourceType/:resourceId/comments` and `/count`: `400` (invalid/unlisted `allowedResourceTypes`, checked BEFORE access policy) -> `404` (denied/closed/unregistered parent access policy) -> `200`.
 *   - Single-comment routes (`/comments/:commentId` GET/PUT/DELETE/replies): `404` (missing comment, unlisted `allowedResourceTypes`, or denied/closed parent access), `401` signed out on PUT/DELETE, `403` non-author PUT (including parent moderator and guest comments) or non-author/non-moderator DELETE, `204` DELETE by author or parent moderator (`action: 'moderate'`), `200` GET/PUT/replies.
 * - **Express router options (`@molecule/api-resource-comment/express`):** `createCommentRouter(options?)` accepts `allowGuestComments` (default `false`), `allowedResourceTypes`, `resourceTypePattern` (default `/^[a-z][a-z0-9_-]{0,63}$/i`), `defaultLimit` (integer `1..100`, default `20`, throws `RangeError` otherwise), `requireAccessPolicy` (default `false`), `rateLimit` (default `true`, using `'comment:create'` on POST and `'comment:mutate'` on PUT/DELETE, or `false`/custom `RequestHandler`), and `createSchema`/`updateSchema` overrides (mandatory body, guest `authorName`, and UUID `parentId` invariants always run after custom parsing).
 * - **Guest policy, validation & limits (`COMMENT_LIMITS`):** `body` is trimmed `1..10_000` chars (`bodyMax`); guest `authorName` is required and trimmed `1..120` chars (`authorNameMax`) when `allowGuestComments: true`, and stripped for signed-in callers before validation; `maxDefaultLimit` is `100`. Direct `createComment(..., null, data)` enforces the same guest `authorName` rule; portable `requestHandlerMap.create` always requires auth (`401`) and portable `update`/`del` collapse unauthorized mutations to `404`.
 * - **Routes & envelopes:** `GET /:resourceType/:resourceId/comments`, `GET /comments/:commentId/replies`, `getCommentsByResource()`, and `getReplies()` return `PaginatedResult<Comment>` (`{ data: Comment[], total, limit, offset }`). `GET .../comments/count` returns `{ count: number }` including replies. `Comment` shape: `{ id, number?, resourceType, resourceId, userId, authorName?, author?, parentId, body, editedAt, createdAt, updatedAt }`.
 * - **Query params:** `?limit=` (default `20`, max `100` in router / `500` in portable handlers), `?offset=` (default `0`), `?order=asc|desc` (defaults to `'desc'` top-level and `'asc'` replies).
 * - **Parent access policies & canonical IDs:** `registerResourceAccessPolicy(resourceType, check, { resolveResourceId })`, `registerResourceIdResolver`, and `registerResourceTypeAlias` (for example `'articles' -> 'article'` and slug -> UUID) resolve canonical `(resourceType, resourceId)` ONCE per operation before auth and storage (preserving existing resolvers unless overridden or `{ resolveResourceId: null }`). Policies return `404` when denied (no draft-slug oracle). Zero registered policies default open unless `requireAccessPolicy: true`; once any policy is registered, unregistered types fail closed with `404` unless a `'*'` wildcard allows them. `createComment` runs resolution, policy, parent match, and insert atomically in a transaction when supported. Parent targets have no DB FK: validate existence in domain code if orphaned threads matter.
 * - **Sequential integer numbers:** `createComment()` and `createNumberedComment()` assign sequential `number` (`1, 2, ...`) automatically; paginated reads include `number`. Address integer comment IDs with `getCommentByNumber(n)` and backfill unnumbered rows with `numberComment(id)`. Never derive IDs from page index or read missing `commentNumbers(ids)` entries as `0`.
 *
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
 * ### Schema, Cleanup & Client Wiring
 *
 * - **Setup SQL:** scaffolds listing this package replay `src/__setup__/comments.sql` and `src/__setup__/comment_numbers.sql` on boot; do not duplicate them into `api/migrations/`. Apps adding this package later must apply both files before use.
 * - **Cascade cleanup on parent deletion:** copy `sql/<dialect>/user.sql` and (with articles) `sql/<dialect>/article.sql` into numbered app migrations (`sqlite` for SQLite/D1, `postgresql` for Postgres 14+/PGlite, `mysql` for MySQL 8.4; on MySQL add `sql/mysql/user-article-cascade.sql` only when `articles.authorId` cascades on `users.id`). Triggers delete threads, replies, and numbers in the same transaction and clear deleted author references; adapt predicates if storing custom `resourceType` or parent keys.
 * - **Client list unwrapping & thread IDs:** pass the full `HttpResponse` to `unwrapList(res)` from `@molecule/app-http` (do not read `res.data` as a bare array). Address `/:resourceType/:resourceId/comments` with the route identifier when it matches the API key; if the route carries a slug where an ID is needed, resolve it first and keep submit controls visibly disabled until ready (never silently return in `onSubmit`). Edit/delete comments by `:commentId`.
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
