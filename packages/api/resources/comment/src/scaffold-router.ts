import { type Request, type Response, Router } from 'express'

import {
  getUserId,
  queryLimit,
  queryOffset,
  queryString,
  rateLimitResourceRoute,
  sendError,
  sendForbidden,
  sendNotFound,
  sendServerError,
  sendUnauthorized,
  sendValidationError,
} from '@molecule/api-resource'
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
// persistence, sequential numbering, author hydration, and authorization:
// comment authors may edit or delete their own comments, and parent-resource
// owners authorized via registerResourceAccessPolicy(..., action: 'moderate')
// may delete any comment (including guest comments) on resources they own.
// Fail-closed access: once any sibling resource registers a policy via
// registerResourceAccessPolicy() (e.g. articles.ts), unregistered resourceTypes
// and private/draft parents are refused with 404.
// Set ALLOW_GUEST_COMMENTS = true on public sites (e.g. blogs) so unauthenticated
// readers may post comments by supplying `authorName` (rate-limited; signed-in
// users always post under their account to prevent spoofing).
const ALLOW_GUEST_COMMENTS = false
const RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i
const router = Router()

/** Read an optional sort direction (`'asc'` or `'desc'`). */
function queryOrder(value: unknown): 'asc' | 'desc' | undefined {
  return value === 'asc' || value === 'desc' ? value : undefined
}

/** Validate `resourceType` and `resourceId` path params. */
function resourceParams(
  req: Request,
  res: Response,
): { resourceType: string; resourceId: string } | null {
  const resourceType = queryString(req.params.resourceType)
  const resourceId = queryString(req.params.resourceId)
  if (!resourceType || !resourceId || !RESOURCE_TYPE_PATTERN.test(resourceType)) {
    sendError(res, 400, 'comment.error.missingResource', 'Resource type and ID are required')
    return null
  }
  return { resourceType, resourceId }
}

const rateLimitComments = rateLimitResourceRoute('comment:create', getUserId)
const rateLimitCommentMutate = rateLimitResourceRoute('comment:mutate', getUserId)

router.post('/:resourceType/:resourceId/comments', rateLimitComments, async (req, res) => {
  const userId = getUserId(res)
  if (!userId && !ALLOW_GUEST_COMMENTS) return sendUnauthorized(res)
  const params = resourceParams(req, res)
  if (!params) return

  const parsed = createCommentSchema.safeParse(req.body)
  if (!parsed.success) {
    return sendValidationError(res, 'comment.error.validationFailed', parsed.error.issues)
  }
  if (!userId && !parsed.data.authorName) {
    return sendValidationError(res, 'comment.error.validationFailed', [
      { path: ['authorName'], message: 'Name is required' },
    ])
  }

  try {
    const payload = userId ? { ...parsed.data, authorName: undefined } : parsed.data
    const comment = await createComment(params.resourceType, params.resourceId, userId, payload)
    res.status(201).json(comment)
  } catch (error) {
    if (error instanceof CommentResourceAccessError) return sendNotFound(res)
    sendServerError(res, 'comment.error.createFailed', 'Failed to create comment', error, {
      ...params,
      userId,
    })
  }
})

router.get('/:resourceType/:resourceId/comments', async (req, res) => {
  const params = resourceParams(req, res)
  if (!params) return
  try {
    if (
      !(await canAccessCommentResource(
        params.resourceType,
        params.resourceId,
        'read',
        getUserId(res) ?? undefined,
      ))
    ) {
      return sendNotFound(res)
    }
    res.json(
      await getCommentsByResource(params.resourceType, params.resourceId, {
        limit: queryLimit(req.query.limit) ?? 20,
        offset: queryOffset(req.query.offset) ?? 0,
        order: queryOrder(req.query.order),
      }),
    )
  } catch (error) {
    sendServerError(res, 'comment.error.listFailed', 'Failed to list comments', error, params)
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
        getUserId(res) ?? undefined,
      ))
    ) {
      return sendNotFound(res)
    }
    const count = await getCommentCount(params.resourceType, params.resourceId)
    res.json({ count })
  } catch (error) {
    sendServerError(res, 'comment.error.countFailed', 'Failed to count comments', error, params)
  }
})

router.get('/comments/:commentId', async (req, res) => {
  const commentId = queryString(req.params.commentId)
  if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
  try {
    const comment = await getCommentById(commentId)
    if (!comment) return sendNotFound(res)
    if (
      !(await canAccessCommentResource(
        comment.resourceType,
        comment.resourceId,
        'read',
        getUserId(res) ?? undefined,
      ))
    ) {
      return sendNotFound(res)
    }
    res.json(comment)
  } catch (error) {
    sendServerError(res, 'comment.error.readFailed', 'Failed to read comment', error, { commentId })
  }
})

router.put('/comments/:commentId', rateLimitCommentMutate, async (req, res) => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  const commentId = queryString(req.params.commentId)
  if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
  const parsed = updateCommentSchema.safeParse(req.body)
  if (!parsed.success) {
    return sendValidationError(res, 'comment.error.validationFailed', parsed.error.issues)
  }
  try {
    const existing = await getCommentById(commentId)
    if (
      !existing ||
      !(await canAccessCommentResource(existing.resourceType, existing.resourceId, 'read', userId))
    ) {
      return sendNotFound(res)
    }
    if (existing.userId !== userId) {
      return sendForbidden(
        res,
        'comment.error.forbidden',
        'Only the comment author can edit this comment',
      )
    }
    const updated = await updateComment(commentId, userId, parsed.data)
    if (!updated) return sendNotFound(res)
    res.json(updated)
  } catch (error) {
    sendServerError(res, 'comment.error.updateFailed', 'Failed to update comment', error, {
      commentId,
      userId,
    })
  }
})

router.delete('/comments/:commentId', rateLimitCommentMutate, async (req, res) => {
  const userId = getUserId(res)
  if (!userId) return sendUnauthorized(res)
  const commentId = queryString(req.params.commentId)
  if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
  try {
    const existing = await getCommentById(commentId)
    if (
      !existing ||
      !(await canAccessCommentResource(existing.resourceType, existing.resourceId, 'read', userId))
    ) {
      return sendNotFound(res)
    }
    const isCommentAuthor = existing.userId !== null && existing.userId === userId
    const canModerate =
      isCommentAuthor ||
      (await canAccessCommentResource(
        existing.resourceType,
        existing.resourceId,
        'moderate',
        userId,
      ))
    if (!canModerate) {
      return sendForbidden(
        res,
        'comment.error.forbidden',
        'Only the comment author or resource owner can delete this comment',
      )
    }
    const deleted = await deleteComment(commentId, userId)
    if (!deleted) return sendNotFound(res)
    res.status(204).end()
  } catch (error) {
    sendServerError(res, 'comment.error.deleteFailed', 'Failed to delete comment', error, {
      commentId,
      userId,
    })
  }
})

router.get('/comments/:commentId/replies', async (req, res) => {
  const commentId = queryString(req.params.commentId)
  if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
  try {
    const parent = await getCommentById(commentId)
    if (!parent) return sendNotFound(res)
    if (
      !(await canAccessCommentResource(
        parent.resourceType,
        parent.resourceId,
        'read',
        getUserId(res) ?? undefined,
      ))
    ) {
      return sendNotFound(res)
    }
    res.json(
      await getReplies(commentId, {
        limit: queryLimit(req.query.limit) ?? 20,
        offset: queryOffset(req.query.offset) ?? 0,
        order: queryOrder(req.query.order),
      }),
    )
  } catch (error) {
    sendServerError(res, 'comment.error.repliesFailed', 'Failed to list replies', error, {
      commentId,
    })
  }
})

export default router
