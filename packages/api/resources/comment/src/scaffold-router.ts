import { type NextFunction, type Request, type Response, Router } from 'express'

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import {
  consume as consumeRateLimit,
  hasProvider as hasRateLimitProvider,
} from '@molecule/api-rate-limit'
import {
  canAccessCommentResource,
  CommentResourceAccessError,
  createComment,
  createCommentSchema,
  deleteComment,
  getCommentById,
  getCommentCount,
  getCommentsByResource,
  getReplies,
  updateComment,
  updateCommentSchema,
} from '@molecule/api-resource-comment'

// Edit paths, allowlisted resource types, and JSON here. Comment services own
// persistence, sequential numbering, author hydration, and ownership checks.
// Fail-closed access: once any sibling resource registers a policy via
// registerResourceAccessPolicy() (e.g. articles.ts), unregistered resourceTypes
// and private/draft parents are refused with 404.
const router = Router()

/** Maximum page size accepted by comment listing endpoints. */
const MAX_LIST_LIMIT = 100
/** Valid slug pattern for polymorphic `resourceType` path segments. */
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i

/** Read the authenticated session user ID without type casts. */
function viewerId(res: Response): string | undefined {
  const session: unknown = res.locals.session
  if (typeof session !== 'object' || session === null || !('userId' in session)) return undefined
  return typeof session.userId === 'string' && session.userId ? session.userId : undefined
}

/** Read a single string route param. */
function paramString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** Read an optional bounded page size (`1..MAX_LIST_LIMIT`). */
function queryLimit(value: unknown): number {
  const parsed = parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.min(MAX_LIST_LIMIT, Math.max(1, parsed)) : 20
}

/** Read an optional non-negative pagination offset. */
function queryOffset(value: unknown): number {
  const parsed = parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0
}

/** Read an optional sort direction (`'asc'` or `'desc'`). */
function queryOrder(value: unknown): 'asc' | 'desc' | undefined {
  if (value === 'asc' || value === 'desc') return value
  return undefined
}

/** Send an i18n-formatted error response. */
function errorResponse(res: Response, status: number, key: string, fallback: string): void {
  res.status(status).json({ error: t(key, undefined, { defaultValue: fallback }), errorKey: key })
}

/** Answer a request missing a valid signed-in session. */
function unauthorized(res: Response): void {
  errorResponse(res, 401, 'resource.error.unauthorized', 'Unauthorized.')
}

/** Answer a request for a missing or inaccessible comment or parent resource. */
function notFound(res: Response): void {
  errorResponse(res, 404, 'resource.error.notFound', 'Not found.')
}

/** Answer a request with invalid input fields. */
function invalid(
  res: Response,
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): void {
  res.status(400).json({
    error: issues
      .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
      .join(', '),
    errorKey: 'comment.error.validationFailed',
  })
}

/** Validate `resourceType` and `resourceId` path params. */
function resourceParams(
  req: Request,
  res: Response,
): { resourceType: string; resourceId: string } | null {
  const resourceType = paramString(req.params.resourceType)
  const resourceId = paramString(req.params.resourceId)
  if (!resourceType || !resourceId || !RESOURCE_TYPE_PATTERN.test(resourceType)) {
    errorResponse(res, 400, 'comment.error.missingResource', 'Resource type and ID are required')
    return null
  }
  return { resourceType, resourceId }
}

/** Throttle comment creation when a rate-limit provider is bonded. */
async function rateLimitComments(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!hasRateLimitProvider()) {
    next()
    return
  }
  const key = `comments:create:${viewerId(res) ?? req.ip ?? 'unknown'}`
  const result = await consumeRateLimit(key)
  if (!result.allowed) {
    const retryAfter =
      result.retryAfter ?? Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000))
    res.set('Retry-After', String(retryAfter))
    errorResponse(
      res,
      429,
      'rateLimit.error.tooManyRequests',
      'Too many requests. Please try again later.',
    )
    return
  }
  next()
}

router.post('/:resourceType/:resourceId/comments', rateLimitComments, async (req, res) => {
  const userId = viewerId(res)
  if (!userId) {
    unauthorized(res)
    return
  }
  const params = resourceParams(req, res)
  if (!params) return

  const parsed = createCommentSchema.safeParse(req.body)
  if (!parsed.success) {
    invalid(res, parsed.error.issues)
    return
  }

  try {
    const comment = await createComment(params.resourceType, params.resourceId, userId, parsed.data)
    res.status(201).json(comment)
  } catch (error) {
    if (error instanceof CommentResourceAccessError) {
      notFound(res)
      return
    }
    logger.error('Failed to create comment', { ...params, userId, error })
    errorResponse(res, 500, 'comment.error.createFailed', 'Failed to create comment')
  }
})

router.get('/:resourceType/:resourceId/comments', async (req, res) => {
  const params = resourceParams(req, res)
  if (!params) return

  const limit = queryLimit(req.query.limit)
  const offset = queryOffset(req.query.offset)
  const order = queryOrder(req.query.order)

  try {
    if (
      !(await canAccessCommentResource(
        params.resourceType,
        params.resourceId,
        'read',
        viewerId(res),
      ))
    ) {
      notFound(res)
      return
    }
    res.json(
      await getCommentsByResource(params.resourceType, params.resourceId, { limit, offset, order }),
    )
  } catch (error) {
    logger.error('Failed to list comments', { ...params, error })
    errorResponse(res, 500, 'comment.error.listFailed', 'Failed to list comments')
  }
})

router.get('/:resourceType/:resourceId/comments/count', async (req, res) => {
  const params = resourceParams(req, res)
  if (!params) return

  try {
    if (
      !(await canAccessCommentResource(
        params.resourceType,
        params.resourceId,
        'read',
        viewerId(res),
      ))
    ) {
      notFound(res)
      return
    }
    const count = await getCommentCount(params.resourceType, params.resourceId)
    res.json({ count })
  } catch (error) {
    logger.error('Failed to count comments', { ...params, error })
    errorResponse(res, 500, 'comment.error.countFailed', 'Failed to count comments')
  }
})

router.get('/comments/:commentId', async (req, res) => {
  const commentId = paramString(req.params.commentId)
  if (!commentId) {
    errorResponse(res, 400, 'comment.error.missingId', 'Comment ID is required')
    return
  }

  try {
    const comment = await getCommentById(commentId)
    if (!comment) {
      notFound(res)
      return
    }
    if (
      !(await canAccessCommentResource(
        comment.resourceType,
        comment.resourceId,
        'read',
        viewerId(res),
      ))
    ) {
      notFound(res)
      return
    }
    res.json(comment)
  } catch (error) {
    logger.error('Failed to read comment', { commentId, error })
    errorResponse(res, 500, 'comment.error.readFailed', 'Failed to read comment')
  }
})

router.put('/comments/:commentId', async (req, res) => {
  const userId = viewerId(res)
  if (!userId) {
    unauthorized(res)
    return
  }
  const commentId = paramString(req.params.commentId)
  if (!commentId) {
    errorResponse(res, 400, 'comment.error.missingId', 'Comment ID is required')
    return
  }

  const parsed = updateCommentSchema.safeParse(req.body)
  if (!parsed.success) {
    invalid(res, parsed.error.issues)
    return
  }

  try {
    const updated = await updateComment(commentId, userId, parsed.data)
    if (!updated) {
      errorResponse(
        res,
        404,
        'comment.error.notFoundOrForbidden',
        'Comment not found or not owned by user',
      )
      return
    }
    res.json(updated)
  } catch (error) {
    logger.error('Failed to update comment', { commentId, userId, error })
    errorResponse(res, 500, 'comment.error.updateFailed', 'Failed to update comment')
  }
})

router.delete('/comments/:commentId', async (req, res) => {
  const userId = viewerId(res)
  if (!userId) {
    unauthorized(res)
    return
  }
  const commentId = paramString(req.params.commentId)
  if (!commentId) {
    errorResponse(res, 400, 'comment.error.missingId', 'Comment ID is required')
    return
  }

  try {
    const deleted = await deleteComment(commentId, userId)
    if (!deleted) {
      errorResponse(
        res,
        404,
        'comment.error.notFoundOrForbidden',
        'Comment not found or not owned by user',
      )
      return
    }
    res.status(204).end()
  } catch (error) {
    logger.error('Failed to delete comment', { commentId, userId, error })
    errorResponse(res, 500, 'comment.error.deleteFailed', 'Failed to delete comment')
  }
})

router.get('/comments/:commentId/replies', async (req, res) => {
  const commentId = paramString(req.params.commentId)
  if (!commentId) {
    errorResponse(res, 400, 'comment.error.missingId', 'Comment ID is required')
    return
  }

  const limit = queryLimit(req.query.limit)
  const offset = queryOffset(req.query.offset)
  const order = queryOrder(req.query.order)

  try {
    const parent = await getCommentById(commentId)
    if (!parent) {
      notFound(res)
      return
    }
    if (
      !(await canAccessCommentResource(
        parent.resourceType,
        parent.resourceId,
        'read',
        viewerId(res),
      ))
    ) {
      notFound(res)
      return
    }
    res.json(await getReplies(commentId, { limit, offset, order }))
  } catch (error) {
    logger.error('Failed to list replies', { commentId, error })
    errorResponse(res, 500, 'comment.error.repliesFailed', 'Failed to list replies')
  }
})

export default router
