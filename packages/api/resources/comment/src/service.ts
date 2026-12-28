/**
 * Comment business logic service.
 *
 * Uses the abstract DataStore from `@molecule/api-database` for all
 * persistence — never raw SQL.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import {
  count,
  create as dbCreate,
  deleteById,
  findById,
  findMany,
  getActiveTransaction,
  getPool,
  hasPool,
  hasStore,
  updateById,
  type WhereCondition,
  withTransaction,
} from '@molecule/api-database'
import { logger } from '@molecule/api-logger'

import {
  authorizeCommentResource,
  CommentParentError,
  CommentResourceAccessError,
  getAliasedResourceTypes,
  getResourceAccessPolicy,
  getResourceIdResolver,
  hasResourceAccessPolicies,
  resolveCanonicalResourceType,
  resolveCommentResourceTarget,
} from './authorizers/index.js'
import { allocateCommentNumber, numbersForComments } from './numbering.js'
import type { NumberedComment } from './numbers.js'
import { lookupOptionalArticleId, runOptionalStep } from './optional-query.js'
import type {
  Comment,
  CommentAuthor,
  CreateCommentInput,
  PaginatedResult,
  PaginationOptions,
  UpdateCommentInput,
} from './types.js'
import { COMMENT_LIMITS } from './validation.js'

const TABLE = 'comments'
const PUBLIC_PROFILES_KEY = Symbol.for('@molecule/api-resource/public-profiles')
const TX_MUTATION_QUEUE_KEY = Symbol.for('@molecule/api-resource/tx-mutation-queue')
const TX_MUTATION_HELD_KEY = Symbol.for('@molecule/api-resource/tx-mutation-held-v2')

interface TxLockFrame {
  active: boolean
  tail: Promise<void>
  nestedCount: number
  prePolicyArticleId?: string | null
  parent?: TxLockFrame
}

/** Shared per-transaction WeakMap serializing concurrent article and comment mutations on one shared transaction. */
function getTxMutationQueueMap(): WeakMap<object, Promise<unknown>> {
  const holder = globalThis as typeof globalThis & {
    [TX_MUTATION_QUEUE_KEY]?: WeakMap<object, Promise<unknown>>
  }
  holder[TX_MUTATION_QUEUE_KEY] ??= new WeakMap<object, Promise<unknown>>()
  return holder[TX_MUTATION_QUEUE_KEY]
}

/** Shared AsyncLocalStorage tracking revocable transaction mutation lock frames per async chain. */
function getTxMutationHeldAls(): AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>> {
  const holder = globalThis as typeof globalThis & {
    [TX_MUTATION_HELD_KEY]?: AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>>
  }
  holder[TX_MUTATION_HELD_KEY] ??= new AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>>()
  return holder[TX_MUTATION_HELD_KEY]
}

/** Awaits `frame.tail` repeatedly until no new nested mutations attach during the drain. */
async function drainTailUntilStable(frame: TxLockFrame): Promise<void> {
  let drainedTail: Promise<void>
  do {
    drainedTail = frame.tail
    await drainedTail
  } while (frame.tail !== drainedTail)
}

/**
 * Serializes concurrent comment and parent-resource mutations sharing one active transaction
 * object using a revocable recursive-lock tree:
 *
 * - Top-level concurrent calls serialize on `queues.get(tx)`.
 * - Re-entrant nested calls within an active lock frame serialize one-at-a-time on the
 *   enclosing frame's `tail` (preventing both deadlock and concurrent nested sibling races).
 * - Ownership expires immediately on release (`active = false`) after draining `tail`, so
 *   deferred/escaped callbacks scheduled inside a policy still serialize on top-level `queues`.
 */
async function runSerializedMutationInTx<T>(tx: object, fn: () => Promise<T>): Promise<T> {
  const als = getTxMutationHeldAls()
  const held = als.getStore()
  let activeParent = held?.get(tx)
  while (activeParent && !activeParent.active) {
    activeParent = activeParent.parent
  }
  const isNested = Boolean(activeParent)

  const queues = getTxMutationQueueMap()
  const previous = isNested ? activeParent!.tail : (queues.get(tx) ?? Promise.resolve())
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const nextTail = previous.then(() => gate)
  if (isNested) {
    activeParent!.tail = nextTail
    activeParent!.nestedCount += 1
  } else {
    queues.set(tx, nextTail)
  }

  await previous
  const myFrame: TxLockFrame = {
    active: true,
    tail: Promise.resolve(),
    nestedCount: 0,
    parent: activeParent,
  }
  const nextHeld = new Map(held)
  nextHeld.set(tx, myFrame)
  try {
    return await als.run(nextHeld, fn)
  } finally {
    myFrame.active = false
    await drainTailUntilStable(myFrame)
    release()
    if (!isNested && queues.get(tx) === nextTail) {
      queues.delete(tx)
    }
  }
}

/**
 * Closes the current transaction lock frame to further nested mutations and awaits any
 * already-attached nested mutations (such as an unawaited `updateArticle()` or
 * `deleteArticle()` started inside a custom comment access policy) before inserting.
 *
 * @param tx - Active transaction object, if any.
 * @returns `true` if at least one nested mutation attached to this frame.
 */
async function drainActiveTxFrame(
  tx: object | undefined,
): Promise<{ nestedRan: boolean; prePolicyArticleId: string | null }> {
  if (!tx) return { nestedRan: false, prePolicyArticleId: null }
  const frame = getTxMutationHeldAls().getStore()?.get(tx)
  if (!frame) return { nestedRan: false, prePolicyArticleId: null }
  frame.active = false
  await drainTailUntilStable(frame)
  return {
    nestedRan: frame.nestedCount > 0,
    prePolicyArticleId: frame.prePolicyArticleId ?? null,
  }
}

type PublicProfilesLoader = (userIds: readonly string[]) => Promise<Map<string, CommentAuthor>>

/**
 * Load public author profiles in one batch query when `@molecule/api-resource-user` is loaded.
 * Checks table presence via read-only catalog inspection inside real SQL transactions so a
 * missing `users` table never aborts PostgreSQL/PGlite transactions (`25P02`) or rolls back
 * concurrent sibling writes.
 */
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
    const step = await runOptionalStep('users', () => loader(userIds))
    if (!step.ok || step.value.size === 0) return comments
    return comments.map((comment) => {
      const author = comment.userId ? step.value.get(comment.userId) : undefined
      return author ? { ...comment, author } : comment
    })
  } catch (error) {
    if (getActiveTransaction()) throw error
    logger.warn('Failed to load comment author profiles', { error })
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
  if (trimmedBody.length > COMMENT_LIMITS.bodyMax) {
    throw new Error(`Comment body must be at most ${COMMENT_LIMITS.bodyMax} characters`)
  }
  const guestName = userId ? null : (data.authorName?.trim() ?? '')
  if (!userId && !guestName) {
    throw new Error('Author name is required for guest comments')
  }
  if (guestName && guestName.length > COMMENT_LIMITS.authorNameMax) {
    throw new Error(`Author name must be at most ${COMMENT_LIMITS.authorNameMax} characters`)
  }

  const hasPolicies = hasResourceAccessPolicies()
  const policy = getResourceAccessPolicy(resourceType)
  const idResolver = getResourceIdResolver(resourceType)
  const needsArticleGuard =
    !hasPolicies && hasStore() && (resourceType === 'article' || resourceType === 'articles')

  const execute = async (): Promise<NumberedComment> => {
    const canonicalInputType = resolveCanonicalResourceType(resourceType)
    const beforeArticle =
      canonicalInputType === 'article' || canonicalInputType === 'articles'
        ? await lookupOptionalArticleId(resourceId)
        : null

    const target = await authorizeCommentResource(resourceType, resourceId, 'create', userId)
    if (!target) {
      throw new CommentResourceAccessError(resourceType, resourceId)
    }

    // Close the current lock frame and drain any unawaited nested mutation started during
    // authorization before inserting so a mid-flight rename, delete, or slug swap to another
    // article cannot complete between authorization and INSERT and transfer the comment.
    const { nestedRan, prePolicyArticleId } = await drainActiveTxFrame(getActiveTransaction())
    if (nestedRan && (target.resourceType === 'article' || target.resourceType === 'articles')) {
      const afterArticle = await lookupOptionalArticleId(target.resourceId)
      if (afterArticle.tablePresent) {
        const beforeArticleId = beforeArticle?.tablePresent ? beforeArticle.id : null
        const expectedArticleId = beforeArticleId ?? prePolicyArticleId
        if (
          afterArticle.id === null ||
          (expectedArticleId !== null && afterArticle.id !== expectedArticleId)
        ) {
          throw new CommentResourceAccessError(resourceType, resourceId)
        }
      }
    }

    let storedResourceType = target.resourceType
    if (data.parentId !== undefined) {
      const parent = await findById<Comment>(TABLE, data.parentId)
      const allowedParentTypes = getAliasedResourceTypes(target.resourceType)
      if (
        !parent ||
        !allowedParentTypes.includes(parent.resourceType) ||
        parent.resourceId !== target.resourceId
      ) {
        throw new CommentParentError(data.parentId, target.resourceType, target.resourceId)
      }
      // Match the parent row's stored resourceType so replies to visible aliased legacy parents
      // satisfy the composite foreign key and remain visible in getReplies/getCommentCount
      // before and after explicit migration.
      storedResourceType = parent.resourceType
    }

    const result = await dbCreate<Comment>(TABLE, {
      resourceType: storedResourceType,
      resourceId: target.resourceId,
      userId,
      ...(guestName ? { authorName: guestName } : {}),
      parentId: data.parentId ?? null,
      body: trimmedBody,
      editedAt: null,
    })
    const comment = result.data!
    try {
      return {
        ...comment,
        number: await allocateCommentNumber(comment.id),
      }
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

  // When a parent-resource policy, canonical ID resolver, built-in article guard, or
  // parentId reply check is active and the bonded pool supports interactive transactions,
  // run the checks and insert atomically to prevent check-then-write races. When already
  // inside a caller-managed transaction, serialize through the shared per-transaction
  // mutation queue so concurrent article renames/deletes cannot interleave between
  // authorization and insertion.
  let numbered: NumberedComment
  const activeTx = getActiveTransaction()
  if (activeTx) {
    numbered = await runSerializedMutationInTx(activeTx, execute)
  } else if (
    (policy || idResolver || needsArticleGuard || Boolean(data.parentId)) &&
    hasPool() &&
    typeof getPool().transaction === 'function'
  ) {
    numbered = await withTransaction(() => {
      const tx = getActiveTransaction()
      return tx ? runSerializedMutationInTx(tx, execute) : execute()
    })
  } else {
    numbered = await execute()
  }

  // Author profile hydration is optional display enrichment after the comment and number
  // have been written. Degrade cleanly to the unhydrated comment unless the enclosing SQL
  // transaction is already aborted (e.g. PostgreSQL/PGlite 25P02), in which case COMMIT
  // will roll back the insert so we must propagate the error instead of returning 201.
  try {
    const [hydrated] = await withAuthors([numbered])
    return hydrated!
  } catch (error) {
    const activeTx = getActiveTransaction()
    if (activeTx && typeof activeTx.query === 'function') {
      try {
        await activeTx.query('SELECT 1')
      } catch (_probeError) {
        throw error
      }
    }
    logger.warn('Failed to load comment author profile after comment creation', {
      commentId: numbered.id,
      userId,
      error,
    })
    return numbered
  }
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
  options: PaginationOptions & { resolved?: boolean } = {},
): Promise<PaginatedResult<Comment>> {
  const limit = options.limit ?? 20
  const offset = options.offset ?? 0
  const direction = options.order === 'asc' ? 'asc' : 'desc'

  const target = options.resolved
    ? { resourceType, resourceId }
    : await resolveCommentResourceTarget(resourceType, resourceId)
  if (!target) {
    return { data: [], total: 0, limit, offset }
  }

  const matchingTypes = getAliasedResourceTypes(target.resourceType)
  const resourceTypeFilter: WhereCondition =
    matchingTypes.length > 1
      ? { field: 'resourceType', operator: 'in', value: matchingTypes }
      : { field: 'resourceType', operator: '=', value: target.resourceType }

  const where: WhereCondition[] = [
    resourceTypeFilter,
    { field: 'resourceId', operator: '=', value: target.resourceId },
    { field: 'parentId', operator: 'is_null' },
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
  const trimmedBody = data.body.trim()
  if (!trimmedBody) {
    throw new Error('Comment body is required')
  }
  if (trimmedBody.length > COMMENT_LIMITS.bodyMax) {
    throw new Error(`Comment body must be at most ${COMMENT_LIMITS.bodyMax} characters`)
  }

  const existing = await findById<Comment>(TABLE, commentId)
  if (!existing || !existing.userId || existing.userId !== userId) return null

  const result = await updateById<Comment>(TABLE, commentId, {
    body: trimmedBody,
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
 * Before deleting, detaches any descendant rows belonging to a different resource so
 * deleting a comment can never cascade into another resource's comments even on legacy
 * databases without the composite foreign key.
 *
 * @param commentId - The comment's UUID. To delete by the integer number an
 *   API exposes, look the row up with
 *   `getCommentByNumber(number)` and pass its `id`.
 * @param userId - The requesting user's ID (comment owner or parent-resource moderator).
 * @returns `true` if deleted, `false` if not found or unauthorized.
 */
export async function deleteComment(commentId: string, userId: string): Promise<boolean> {
  const execute = async (): Promise<boolean> => {
    const existing = await findById<Comment>(TABLE, commentId)
    if (!existing) return false

    const isOwner = Boolean(existing.userId && existing.userId === userId)
    if (!isOwner) {
      const policy = getResourceAccessPolicy(existing.resourceType)
      if (
        policy ||
        (!hasResourceAccessPolicies() &&
          hasStore() &&
          (existing.resourceType === 'article' || existing.resourceType === 'articles'))
      ) {
        const target = await authorizeCommentResource(
          existing.resourceType,
          existing.resourceId,
          'moderate',
          userId,
        )
        if (!target) return false
      } else {
        return false
      }
    }

    // Protect legacy schemas (single-column parentId FK) from cross-resource ON DELETE CASCADE
    // by detaching any descendant whose resourceType/resourceId differs from the deleted parent,
    // paginating past the database single-read cap (10,000 rows) via keyset pagination.
    const frontier = [commentId]
    const visited = new Set<string>([commentId])
    const childPageSize = 1_000
    while (frontier.length > 0) {
      const batch = frontier.splice(0, 100)
      let lastChildId: string | null = null
      for (;;) {
        const where: WhereCondition[] = [
          { field: 'parentId', operator: 'in', value: batch },
          ...(lastChildId !== null
            ? [{ field: 'id', operator: '>' as const, value: lastChildId }]
            : []),
        ]
        const children = await findMany<Pick<Comment, 'id' | 'resourceType' | 'resourceId'>>(
          TABLE,
          {
            where,
            orderBy: [{ field: 'id', direction: 'asc' }],
            select: ['id', 'resourceType', 'resourceId'],
            limit: childPageSize,
          },
        )
        for (const child of children) {
          if (visited.has(child.id)) continue
          visited.add(child.id)
          if (
            child.resourceType !== existing.resourceType ||
            child.resourceId !== existing.resourceId
          ) {
            await updateById(TABLE, child.id, { parentId: null })
          } else {
            frontier.push(child.id)
          }
        }
        if (children.length < childPageSize) break
        lastChildId = children[children.length - 1]!.id
      }
    }

    await deleteById(TABLE, commentId)
    return true
  }

  const activeTx = getActiveTransaction()
  if (activeTx) {
    return runSerializedMutationInTx(activeTx, execute)
  }
  if (hasPool() && typeof getPool().transaction === 'function') {
    return withTransaction(() => {
      const tx = getActiveTransaction()
      return tx ? runSerializedMutationInTx(tx, execute) : execute()
    })
  }

  return execute()
}

/**
 * Retrieves paginated replies to a comment, constrained to the parent comment's
 * `resourceType` and `resourceId` and ordered by creation date ascending, with
 * each reply's stable `number` when numbered, like `getCommentsByResource`.
 *
 * @param commentId - The parent comment ID.
 * @param options - Pagination options.
 * @returns A paginated result of same-resource reply comments.
 */
export async function getReplies(
  commentId: string,
  options: PaginationOptions = {},
): Promise<PaginatedResult<Comment>> {
  const limit = options.limit ?? 20
  const offset = options.offset ?? 0
  const direction = options.order === 'desc' ? 'desc' : 'asc'

  const parent = await findById<Comment>(TABLE, commentId)
  if (!parent) {
    return { data: [], total: 0, limit, offset }
  }

  const where = [
    { field: 'parentId', operator: '=' as const, value: commentId },
    { field: 'resourceType', operator: '=' as const, value: parent.resourceType },
    { field: 'resourceId', operator: '=' as const, value: parent.resourceId },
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
 * Returns the total number of comments on a resource (including replies).
 *
 * @param resourceType - The type of resource.
 * @param resourceId - The ID of the resource.
 * @returns The total comment count.
 */
export async function getCommentCount(
  resourceType: string,
  resourceId: string,
  options: { resolved?: boolean } = {},
): Promise<number> {
  const target = options.resolved
    ? { resourceType, resourceId }
    : await resolveCommentResourceTarget(resourceType, resourceId)
  if (!target) return 0
  const matchingTypes = getAliasedResourceTypes(target.resourceType)
  const resourceTypeFilter: WhereCondition =
    matchingTypes.length > 1
      ? { field: 'resourceType', operator: 'in', value: matchingTypes }
      : { field: 'resourceType', operator: '=', value: target.resourceType }
  return count(TABLE, [
    resourceTypeFilter,
    { field: 'resourceId', operator: '=', value: target.resourceId },
  ])
}
