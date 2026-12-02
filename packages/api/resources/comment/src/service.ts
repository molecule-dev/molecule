/**
 * Comment business logic service.
 *
 * Uses the abstract DataStore from `@molecule/api-database` for all
 * persistence — never raw SQL.
 *
 * @module
 */

import {
  count,
  create as dbCreate,
  deleteById,
  findById,
  findMany,
  getActiveTransaction,
  getPool,
  hasPool,
  updateById,
  withTransaction,
} from '@molecule/api-database'

import {
  CommentResourceAccessError,
  getResourceAccessPolicy,
  hasResourceAccessPolicies,
} from './authorizers/index.js'
import { allocateCommentNumber, numbersForComments } from './numbering.js'
import type { NumberedComment } from './numbers.js'
import type {
  Comment,
  CommentAuthor,
  CreateCommentInput,
  PaginatedResult,
  PaginationOptions,
  UpdateCommentInput,
} from './types.js'

const TABLE = 'comments'
const PUBLIC_PROFILES_KEY = Symbol.for('@molecule/api-resource/public-profiles')

type PublicProfilesLoader = (userIds: readonly string[]) => Promise<Map<string, CommentAuthor>>

/** Load public author profiles in one batch query when `@molecule/api-resource-user` is loaded. */
async function withAuthors<T extends Comment>(comments: T[]): Promise<T[]> {
  if (comments.length === 0) return comments
  const loader = (
    globalThis as typeof globalThis & { [PUBLIC_PROFILES_KEY]?: PublicProfilesLoader }
  )[PUBLIC_PROFILES_KEY]
  if (!loader) return comments
  const userIds = comments
    .map((comment) => comment.userId)
    .filter((id): id is string => Boolean(id))
  if (userIds.length === 0) return comments
  try {
    const profiles = await loader(userIds)
    if (profiles.size === 0) return comments
    return comments.map((comment) => {
      const author = comment.userId ? profiles.get(comment.userId) : undefined
      return author ? { ...comment, author } : comment
    })
  } catch (_error) {
    // Users table may be absent in isolated comment-only unit tests.
    return comments
  }
}

/** Keep a page's stable integer identities beside its UUIDs without allocating on read. */
async function withNumbers(comments: Comment[]): Promise<Comment[]> {
  const numbers = await numbersForComments(comments.map((comment) => comment.id))
  const numbered = comments.map((comment) => {
    const number = numbers.get(comment.id)
    return number === undefined ? comment : { ...comment, number }
  })
  return withAuthors(numbered)
}

/**
 * Creates a new comment on a resource, with its sequential number.
 *
 * The comment row and its `comment_numbers` row are written together: the
 * returned comment carries `number` (1, 2, 3, …) beside its UUID `id`. An API
 * whose clients address a comment by a stable integer
 * returns `number` as that id and reads it back with
 * `getCommentByNumber(number)` — never hand-build an id from the UUID.
 * `createNumberedComment()` is this same create under the name that path reads
 * best; `numberComment(id)` numbers a row that was inserted without this
 * function.
 *
 * Both `__setup__` SQL files are required (`comments`, `comment_numbers`).
 *
 * @param resourceType - The type of resource being commented on.
 * @param resourceId - The ID of the resource being commented on.
 * @param userId - The ID of the commenting user.
 * @param data - The comment creation input.
 * @returns The created comment with its sequential `number`.
 * @throws {Error} When the comment could not be numbered; the comment row is
 *   removed again so the caller is not told a create failed while it exists.
 */
export async function createComment(
  resourceType: string,
  resourceId: string,
  userId: string | null,
  data: CreateCommentInput,
): Promise<NumberedComment> {
  const trimmedBody = data.body.trim()
  if (!trimmedBody) {
    throw new Error('Comment body is required')
  }
  const guestName = userId ? null : (data.authorName?.trim() ?? '')
  if (!userId && !guestName) {
    throw new Error('Author name is required for guest comments')
  }

  const hasPolicies = hasResourceAccessPolicies()
  const policy = getResourceAccessPolicy(resourceType)

  const execute = async (): Promise<NumberedComment> => {
    if (hasPolicies) {
      if (!policy) {
        throw new CommentResourceAccessError(resourceType, resourceId)
      }
      const allowed = await policy({
        resourceType,
        resourceId,
        action: 'create',
        viewerId: userId,
      })
      if (!allowed) {
        throw new CommentResourceAccessError(resourceType, resourceId)
      }
    }

    const result = await dbCreate<Comment>(TABLE, {
      resourceType,
      resourceId,
      userId,
      ...(guestName ? { authorName: guestName } : {}),
      parentId: data.parentId ?? null,
      body: trimmedBody,
      editedAt: null,
    })
    const comment = result.data!
    try {
      const numbered: NumberedComment = {
        ...comment,
        number: await allocateCommentNumber(comment.id),
      }
      const [hydrated] = await withAuthors([numbered])
      return hydrated!
    } catch (error) {
      // Inside a transaction, throwing rolls back the inserted row automatically.
      // Outside a transaction, remove the unnumbered row manually so the caller is
      // not told a create failed while the row remains behind.
      if (!getActiveTransaction()) {
        try {
          await deleteById(TABLE, comment.id)
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `Could not number comment ${comment.id}, and could not remove the unnumbered row`,
            { cause: cleanupError },
          )
        }
      }
      throw error
    }
  }

  // When a parent-resource policy is active and the bonded pool supports
  // interactive transactions, run the visibility check and insert atomically
  // so a concurrent unpublish/delete cannot race between check and write.
  if (
    policy &&
    !getActiveTransaction() &&
    hasPool() &&
    typeof getPool().transaction === 'function'
  ) {
    return withTransaction(execute)
  }

  return execute()
}

/**
 * Retrieves paginated comments for a resource, ordered by creation date descending.
 * Only returns top-level comments (no replies).
 *
 * The rows carry each comment's UUID `id` and its stable `number` when numbered.
 * An integer-addressed API returns that number as its external id, never the page
 * index. A raw import may have no number; call `numberComment(id)` explicitly
 * before exposing it through an integer-addressed API.
 *
 * @param resourceType - The type of resource.
 * @param resourceId - The ID of the resource.
 * @param options - Pagination options.
 * @returns A paginated result of comments.
 */
export async function getCommentsByResource(
  resourceType: string,
  resourceId: string,
  options: PaginationOptions = {},
): Promise<PaginatedResult<Comment>> {
  const limit = options.limit ?? 20
  const offset = options.offset ?? 0
  const direction = options.order === 'asc' ? 'asc' : 'desc'

  const where = [
    { field: 'resourceType', operator: '=' as const, value: resourceType },
    { field: 'resourceId', operator: '=' as const, value: resourceId },
    { field: 'parentId', operator: 'is_null' as const },
  ]

  const [data, total] = await Promise.all([
    findMany<Comment>(TABLE, {
      where,
      orderBy: [{ field: 'createdAt', direction }],
      limit,
      offset,
    }),
    count(TABLE, where),
  ])

  return { data: await withNumbers(data), total, limit, offset }
}

/**
 * Retrieves a single comment by ID.
 *
 * @param commentId - The comment's UUID. For the sequential integer an
 *   integer-addressed API uses, call `getCommentByNumber(number)` instead.
 * @returns The comment or `null` if not found.
 */
export async function getCommentById(commentId: string): Promise<Comment | null> {
  const comment = await findById<Comment>(TABLE, commentId)
  if (!comment) return null
  const [hydrated] = await withAuthors([comment])
  return hydrated ?? comment
}

/**
 * Updates a comment. Only the comment owner can update.
 *
 * @param commentId - The comment's UUID. For an integer number, resolve it with
 *   `getCommentByNumber(number)` first.
 * @param userId - The requesting user's ID (must match comment owner).
 * @param data - The update input.
 * @returns The updated comment or `null` if not found or unauthorized.
 */
export async function updateComment(
  commentId: string,
  userId: string,
  data: UpdateCommentInput,
): Promise<Comment | null> {
  const existing = await findById<Comment>(TABLE, commentId)
  if (!existing || !existing.userId || existing.userId !== userId) return null

  const result = await updateById<Comment>(TABLE, commentId, {
    body: data.body.trim(),
    editedAt: new Date().toISOString(),
    // Strictly later than the last write: an edit in the same millisecond as the create
    // still shows a changed updatedAt.
    updatedAt: new Date(
      Math.max(Date.now(), (Date.parse(String(existing.updatedAt ?? '')) || 0) + 1),
    ).toISOString(),
  })
  if (!result.data) return null
  const [hydrated] = await withAuthors([result.data])
  return hydrated ?? result.data
}

/**
 * Deletes a comment. Allowed for the comment owner, or for a parent-resource
 * moderator permitted by a registered resource access policy (`action: 'moderate'`),
 * which lets resource owners remove guest or unwanted comments on their own content.
 *
 * @param commentId - The comment's UUID. To delete by the integer number an
 *   API exposes, look the row up with
 *   `getCommentByNumber(number)` and pass its `id`.
 * @param userId - The requesting user's ID (comment owner or parent-resource moderator).
 * @returns `true` if deleted, `false` if not found or unauthorized.
 */
export async function deleteComment(commentId: string, userId: string): Promise<boolean> {
  const existing = await findById<Comment>(TABLE, commentId)
  if (!existing) return false

  const isOwner = Boolean(existing.userId && existing.userId === userId)
  if (!isOwner) {
    const policy = getResourceAccessPolicy(existing.resourceType)
    if (!policy) return false
    const allowed = await policy({
      resourceType: existing.resourceType,
      resourceId: existing.resourceId,
      action: 'moderate',
      viewerId: userId,
    })
    if (!allowed) return false
  }

  await deleteById(TABLE, commentId)
  return true
}

/**
 * Retrieves paginated replies to a comment, ordered by creation date ascending,
 * with each reply's stable `number` when numbered, like `getCommentsByResource`.
 *
 * @param commentId - The parent comment ID.
 * @param options - Pagination options.
 * @returns A paginated result of reply comments.
 */
export async function getReplies(
  commentId: string,
  options: PaginationOptions = {},
): Promise<PaginatedResult<Comment>> {
  const limit = options.limit ?? 20
  const offset = options.offset ?? 0
  const direction = options.order === 'desc' ? 'desc' : 'asc'

  const where = [{ field: 'parentId', operator: '=' as const, value: commentId }]

  const [data, total] = await Promise.all([
    findMany<Comment>(TABLE, {
      where,
      orderBy: [{ field: 'createdAt', direction }],
      limit,
      offset,
    }),
    count(TABLE, where),
  ])

  return { data: await withNumbers(data), total, limit, offset }
}

/**
 * Returns the total number of comments on a resource (including replies).
 *
 * @param resourceType - The type of resource.
 * @param resourceId - The ID of the resource.
 * @returns The total comment count.
 */
export async function getCommentCount(resourceType: string, resourceId: string): Promise<number> {
  return count(TABLE, [
    { field: 'resourceType', operator: '=', value: resourceType },
    { field: 'resourceId', operator: '=', value: resourceId },
  ])
}
