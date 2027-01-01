/**
 * Configurable Express router factory for `@molecule/api-resource-comment`.
 *
 * Encapsulates polymorphic resource validation, rate limiting, fail-closed
 * parent-resource access checks, optional guest posting with anti-spoofing,
 * sequential numbering, replies, counts, and comment-author plus parent-owner
 * moderation authorization.
 *
 * @module
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **HTTP status precedence (`createCommentRouter`):**
 *   - `POST /:resourceType/:resourceId/comments`: `401` (unauthenticated when `allowGuestComments` is `false`) -> `400` (invalid `:resourceType` or unlisted in `allowedResourceTypes`, checked BEFORE access policy) -> `400` (body or guest `authorName` validation) -> `404` (denied, closed, or unregistered parent access policy) -> `400` (invalid or cross-resource `parentId`) -> `201` with `Comment`.
 *   - `GET /:resourceType/:resourceId/comments` and `/count`: `400` (invalid `:resourceType` or unlisted in `allowedResourceTypes`, checked BEFORE access policy) -> `404` (denied, closed, or unregistered parent access policy) -> `200`.
 *   - Single-comment routes (`/comments/:commentId` GET/PUT/DELETE/replies): `404` (missing comment, unlisted `allowedResourceTypes`, or denied/closed/unregistered parent access policy), `401` signed out on PUT/DELETE, `403` non-author PUT (including parent moderator and guest comments) or non-author/non-moderator DELETE, `204` DELETE by author or parent moderator (`action: 'moderate'`), `200` GET/PUT/replies.
 */

import { type Request, type RequestHandler, type Response, Router } from 'express'
import { z } from 'zod'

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
  authorizeCommentResource,
  canAccessCommentResource,
  type CanonicalCommentTarget,
  CommentParentError,
  CommentResourceAccessError,
  getResourceAccessPolicy,
  hasResourceAccessPolicies,
  resolveCanonicalResourceType,
} from './authorizers/index.js'
import { isArticlesTablePresent } from './optional-query.js'
import {
  createComment,
  deleteComment,
  getCommentById,
  getCommentCount,
  getCommentsByResource,
  getReplies,
  updateComment,
} from './service.js'
import type { Comment } from './types.js'
import type { CreateCommentInput, UpdateCommentInput } from './types.js'
import { COMMENT_LIMITS, createCommentSchema, updateCommentSchema } from './validation.js'

const DEFAULT_RESOURCE_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/i
const DEFAULT_LIMIT = 20
const UUID_SCHEMA = z.string().uuid()

/**
 * Configuration options for {@link createCommentRouter}.
 */
export interface CreateCommentRouterOptions {
  /**
   * Allow unauthenticated callers to post comments by supplying `authorName` (1 to 120 chars).
   * Defaults to `false` (unauthenticated POST returns `401`). Signed-in users always post
   * under their session `userId` and any client-supplied `authorName` is stripped before
   * validation and ignored to prevent spoofing.
   */
  allowGuestComments?: boolean
  /**
   * Require a registered parent-resource access policy (or `'*'` wildcard) for every
   * request, failing closed with `404` even when the global policy registry is empty.
   * Defaults to `false` (open when zero policies are registered in the process; fail closed
   * for unregistered resource types once any policy is registered).
   */
  requireAccessPolicy?: boolean
  /**
   * Pattern validated against the `:resourceType` path parameter.
   * Defaults to `/^[a-z][a-z0-9_-]{0,63}$/i`.
   */
  resourceTypePattern?: RegExp
  /**
   * Optional explicit allowlist of `:resourceType` values accepted by the router.
   * Resource-scoped routes reject unlisted types with `400`; single-comment routes hide
   * comments belonging to unlisted types with `404`.
   */
  allowedResourceTypes?: readonly string[]
  /**
   * Optional custom synchronous Zod schema for `POST /:resourceType/:resourceId/comments`
   * request bodies. Mandatory storage and security invariants (trimmed body length, guest
   * `authorName` bounds, UUID `parentId`) are always enforced after custom parsing.
   * Defaults to `createCommentSchema`.
   */
  createSchema?: z.ZodType
  /**
   * Optional custom synchronous Zod schema for `PUT /comments/:commentId` request bodies.
   * Mandatory trimmed body length invariants are always enforced after custom parsing.
   * Defaults to `updateCommentSchema`.
   */
  updateSchema?: z.ZodType
  /**
   * Default page size for list and replies endpoints when `?limit=` is omitted.
   * Must be a finite integer between `1` and `100` (`RangeError` thrown otherwise).
   * Defaults to `20`.
   */
  defaultLimit?: number
  /**
   * Rate limiting for write routes (`POST` uses `'comment:create'`, `PUT` and `DELETE` use
   * `'comment:mutate'`). Set `false` to disable built-in route rate limiting, or pass a
   * custom Express `RequestHandler`. Defaults to `true`.
   */
  rateLimit?: boolean | RequestHandler
}

/** Reads an optional sort direction (`'asc'` or `'desc'`). */
function queryOrder(value: unknown): 'asc' | 'desc' | undefined {
  return value === 'asc' || value === 'desc' ? value : undefined
}

type ValidationIssue = { path: string[]; message: string }

type InvariantResult<T> = { ok: true; data: T } | { ok: false; issues: ValidationIssue[] }

type ParseSchemaResult =
  | { kind: 'ok'; data: unknown }
  | { kind: 'validation'; issues: Array<{ path: PropertyKey[]; message: string }> }
  | { kind: 'error'; error: unknown }

/** Parses a request payload with `safeParseAsync`, catching both sync throws and async rejections cleanly. */
async function safeParseBody(schema: z.ZodType, body: unknown): Promise<ParseSchemaResult> {
  try {
    const parsed = await schema.safeParseAsync(body)
    if (!parsed.success) {
      return {
        kind: 'validation',
        issues: parsed.error.issues.map((issue) => ({
          path: [...issue.path],
          message: issue.message,
        })),
      }
    }
    return { kind: 'ok', data: parsed.data }
  } catch (error) {
    return { kind: 'error', error }
  }
}

/** Strips `authorName` from a shallow object copy without mutating the request body. */
function stripAuthorName(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'authorName') copy[key] = value
  }
  return copy
}

/** Enforces mandatory create invariants after custom or default schema parsing. */
function validateCreateInvariants(
  value: unknown,
  isAuthenticated: boolean,
): InvariantResult<CreateCommentInput> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, issues: [{ path: ['body'], message: 'Comment body is required' }] }
  }
  const issues: ValidationIssue[] = []

  const rawBody = 'body' in value ? value.body : undefined
  let trimmedBody = ''
  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    issues.push({ path: ['body'], message: 'Comment body is required' })
  } else {
    trimmedBody = rawBody.trim()
    if (trimmedBody.length > COMMENT_LIMITS.bodyMax) {
      issues.push({
        path: ['body'],
        message: `Comment body must be at most ${COMMENT_LIMITS.bodyMax} characters`,
      })
    }
  }

  let parentId: string | undefined
  if ('parentId' in value && value.parentId !== undefined && value.parentId !== null) {
    if (typeof value.parentId !== 'string' || !UUID_SCHEMA.safeParse(value.parentId).success) {
      issues.push({ path: ['parentId'], message: 'Parent comment ID must be a valid UUID' })
    } else {
      parentId = value.parentId
    }
  }

  let authorName: string | undefined
  if (!isAuthenticated) {
    const rawAuthorName = 'authorName' in value ? value.authorName : undefined
    if (typeof rawAuthorName !== 'string' || !rawAuthorName.trim()) {
      issues.push({ path: ['authorName'], message: 'Name is required' })
    } else {
      const trimmedName = rawAuthorName.trim()
      if (trimmedName.length > COMMENT_LIMITS.authorNameMax) {
        issues.push({
          path: ['authorName'],
          message: `Name must be at most ${COMMENT_LIMITS.authorNameMax} characters`,
        })
      } else {
        authorName = trimmedName
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    data: {
      body: trimmedBody,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(authorName !== undefined ? { authorName } : {}),
    },
  }
}

/** Enforces mandatory update invariants after custom or default schema parsing. */
function validateUpdateInvariants(value: unknown): InvariantResult<UpdateCommentInput> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, issues: [{ path: ['body'], message: 'Comment body is required' }] }
  }
  const rawBody = 'body' in value ? value.body : undefined
  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    return { ok: false, issues: [{ path: ['body'], message: 'Comment body is required' }] }
  }
  const trimmedBody = rawBody.trim()
  if (trimmedBody.length > COMMENT_LIMITS.bodyMax) {
    return {
      ok: false,
      issues: [
        {
          path: ['body'],
          message: `Comment body must be at most ${COMMENT_LIMITS.bodyMax} characters`,
        },
      ],
    }
  }
  return { ok: true, data: { body: trimmedBody } }
}

/**
 * Creates a complete, secure Express router for the comment resource.
 *
 * Mounts:
 * - `POST /:resourceType/:resourceId/comments`
 * - `GET /:resourceType/:resourceId/comments`
 * - `GET /:resourceType/:resourceId/comments/count`
 * - `GET /comments/:commentId`
 * - `PUT /comments/:commentId`
 * - `DELETE /comments/:commentId`
 * - `GET /comments/:commentId/replies`
 *
 * Contract defaults:
 * - List and replies routes return `{ data: Comment[], total, limit, offset }` (`limit` default `20`,
 *   max `100`; `offset` default `0`; `order` defaults to `'desc'` for top-level comments and `'asc'` for replies).
 * - `allowGuestComments` defaults to `false` (`401` on unauthenticated `POST`); when `true`, guests require
 *   `authorName` (`1..120` chars) and signed-in callers strip client `authorName`.
 * - `PUT /comments/:commentId` requires the authenticated comment author (`200`; returns `403` for
 *   any other signed-in user including the parent-resource owner/moderator and guest comments, `401`
 *   when signed out, and `404` when missing or parent access is closed/denied).
 * - `DELETE /comments/:commentId` allows the comment author OR a parent-resource owner/moderator
 *   authorized under registered resource access (`action: 'moderate'`), returning `204` (for example,
 *   an article owner deleting another user's or guest's comment on their own article receives `204`,
 *   not `403`), `403` for signed-in non-owners/non-moderators, `401` when signed out, and `404` when
 *   missing or when parent access is closed/denied.
 *
 * @param options - Optional router configuration (guest posting, policy enforcement, resource type allowlist, schemas, pagination, rate limiting).
 * @returns The configured Express router.
 */
export function createCommentRouter(options: CreateCommentRouterOptions = {}): Router {
  const allowGuestComments = options.allowGuestComments ?? false
  const requireAccessPolicy = options.requireAccessPolicy ?? false
  const rawPattern = options.resourceTypePattern ?? DEFAULT_RESOURCE_TYPE_PATTERN
  const resourceTypePattern = new RegExp(rawPattern.source, rawPattern.flags.replace(/[gy]/g, ''))
  const allowedResourceTypes = options.allowedResourceTypes
    ? new Set(options.allowedResourceTypes)
    : null
  const createSchema = options.createSchema ?? createCommentSchema
  const updateSchema = options.updateSchema ?? updateCommentSchema

  const rawDefaultLimit = options.defaultLimit ?? DEFAULT_LIMIT
  if (
    typeof rawDefaultLimit !== 'number' ||
    !Number.isInteger(rawDefaultLimit) ||
    rawDefaultLimit < 1 ||
    rawDefaultLimit > COMMENT_LIMITS.maxDefaultLimit
  ) {
    throw new RangeError(
      `defaultLimit must be an integer between 1 and ${COMMENT_LIMITS.maxDefaultLimit}`,
    )
  }
  const defaultLimit = rawDefaultLimit
  const maxLimit = COMMENT_LIMITS.maxDefaultLimit

  const createRateLimit: RequestHandler[] =
    options.rateLimit === false
      ? []
      : typeof options.rateLimit === 'function'
        ? [options.rateLimit]
        : [rateLimitResourceRoute('comment:create', getUserId)]
  const mutateRateLimit: RequestHandler[] =
    options.rateLimit === false
      ? []
      : typeof options.rateLimit === 'function'
        ? [options.rateLimit]
        : [rateLimitResourceRoute('comment:mutate', getUserId)]

  const router: Router = Router()

  /** Validates `:resourceType` and `:resourceId` path params against pattern and allowlist. */
  function resourceParams(
    req: Request,
    res: Response,
  ): { resourceType: string; resourceId: string } | null {
    const resourceType = queryString(req.params.resourceType)
    const resourceId = queryString(req.params.resourceId)
    if (!resourceType || !resourceId || !resourceTypePattern.test(resourceType)) {
      sendError(res, 400, 'comment.error.missingResource', 'Resource type and ID are required')
      return null
    }
    if (allowedResourceTypes && !isAllowedResourceType(resourceType)) {
      sendError(res, 400, 'comment.error.invalidResourceType', 'Unsupported resource type')
      return null
    }
    return { resourceType, resourceId }
  }

  /** Checks whether a route param resourceType is permitted by `allowedResourceTypes`. */
  function isAllowedResourceType(resourceType: string): boolean {
    if (!allowedResourceTypes) return true
    if (allowedResourceTypes.has(resourceType)) return true
    const canonical = resolveCanonicalResourceType(resourceType)
    for (const allowed of allowedResourceTypes) {
      if (resolveCanonicalResourceType(allowed) === canonical) return true
    }
    return false
  }

  /**
   * Authorizes a stored comment against both `allowedResourceTypes` and parent-resource
   * access policies.
   *
   * - Unrelated resource types fail fast before invoking policies.
   * - On cold start (zero registered policies), `'article'` <-> `'articles'` cross-matching
   *   is permitted ONLY when the `articles` table actually exists in the database (so without
   *   an `articles` table, a plural-only allowlist `['articles']` never exposes independent
   *   singular `'article'` comments, while with an `articles` table, singular `['article']`
   *   still authorizes legacy `'articles'` rows without mutating stored comments on read).
   */
  async function authorizeStoredComment(
    comment: Pick<Comment, 'resourceType' | 'resourceId'>,
    action: 'read' | 'moderate',
    viewerId?: string | null,
  ): Promise<CanonicalCommentTarget | null> {
    let articlesTableCache: boolean | undefined
    const hasArticlesTable = async (): Promise<boolean> => {
      articlesTableCache ??= await isArticlesTablePresent()
      return articlesTableCache
    }

    if (allowedResourceTypes && !isAllowedResourceType(comment.resourceType)) {
      const coldArticlePair =
        !hasResourceAccessPolicies() &&
        ((comment.resourceType === 'article' && allowedResourceTypes.has('articles')) ||
          (comment.resourceType === 'articles' && allowedResourceTypes.has('article')))
      if (!coldArticlePair || !(await hasArticlesTable())) {
        return null
      }
    }

    const target = await authorizeCommentResource(
      comment.resourceType,
      comment.resourceId,
      action,
      viewerId,
      { requirePolicy: requireAccessPolicy },
    )
    if (!target) return null

    if (allowedResourceTypes && !isAllowedResourceType(target.resourceType)) {
      const coldPluralAllow =
        !hasResourceAccessPolicies() &&
        target.resourceType === 'article' &&
        allowedResourceTypes.has('articles') &&
        (await hasArticlesTable())
      if (!coldPluralAllow) return null
    }

    return target
  }

  /** Evaluates parent-resource access with the router's `requireAccessPolicy` policy setting. */
  function canAccess(
    resourceType: string,
    resourceId: string,
    action: 'read' | 'create' | 'moderate',
    viewerId?: string | null,
  ): Promise<boolean> {
    return canAccessCommentResource(resourceType, resourceId, action, viewerId, {
      requirePolicy: requireAccessPolicy,
    })
  }

  router.post(
    '/:resourceType/:resourceId/comments',
    ...createRateLimit,
    async (req, res): Promise<void> => {
      const userId = getUserId(res)
      if (!userId && !allowGuestComments) return sendUnauthorized(res)
      const params = resourceParams(req, res)
      if (!params) return

      // Signed-in callers always post under their account; strip any client authorName
      // before validation so a spurious/invalid authorName never rejects a valid submission.
      const candidateBody = userId ? stripAuthorName(req.body) : req.body
      const parsed = await safeParseBody(createSchema, candidateBody)
      if (parsed.kind === 'validation') {
        return sendValidationError(res, 'comment.error.validationFailed', parsed.issues)
      }
      if (parsed.kind === 'error') {
        return sendServerError(
          res,
          'comment.error.invalidSchema',
          'Comment validation schema threw an error',
          parsed.error,
          { ...params, userId },
        )
      }

      const checked = validateCreateInvariants(parsed.data, Boolean(userId))
      if (!checked.ok) {
        return sendValidationError(res, 'comment.error.validationFailed', checked.issues)
      }
      const data = checked.data

      if (requireAccessPolicy && !getResourceAccessPolicy(params.resourceType)) {
        return sendNotFound(res)
      }

      try {
        // Signed-in callers always post under their account; ignore any client authorName.
        const payload = userId
          ? { ...data, authorName: undefined }
          : { ...data, authorName: data.authorName }
        const comment = await createComment(params.resourceType, params.resourceId, userId, payload)
        res.status(201).json(comment)
      } catch (error) {
        if (error instanceof CommentResourceAccessError) return sendNotFound(res)
        if (error instanceof CommentParentError) {
          return sendError(res, error.statusCode, error.errorKey, error.message)
        }
        if (error instanceof z.ZodError) {
          return sendValidationError(res, 'comment.error.validationFailed', error.issues)
        }
        sendServerError(res, 'comment.error.createFailed', 'Failed to create comment', error, {
          ...params,
          userId,
        })
      }
    },
  )

  router.get('/:resourceType/:resourceId/comments', async (req, res): Promise<void> => {
    const params = resourceParams(req, res)
    if (!params) return
    try {
      const target = await authorizeCommentResource(
        params.resourceType,
        params.resourceId,
        'read',
        getUserId(res) ?? undefined,
        { requirePolicy: requireAccessPolicy },
      )
      if (!target) {
        return sendNotFound(res)
      }
      res.json(
        await getCommentsByResource(target.resourceType, target.resourceId, {
          limit: queryLimit(req.query.limit, maxLimit) ?? defaultLimit,
          offset: queryOffset(req.query.offset) ?? 0,
          order: queryOrder(req.query.order),
          resolved: true,
        }),
      )
    } catch (error) {
      sendServerError(res, 'comment.error.listFailed', 'Failed to list comments', error, params)
    }
  })

  router.get('/:resourceType/:resourceId/comments/count', async (req, res): Promise<void> => {
    const params = resourceParams(req, res)
    if (!params) return
    try {
      const target = await authorizeCommentResource(
        params.resourceType,
        params.resourceId,
        'read',
        getUserId(res) ?? undefined,
        { requirePolicy: requireAccessPolicy },
      )
      if (!target) {
        return sendNotFound(res)
      }
      const count = await getCommentCount(target.resourceType, target.resourceId, {
        resolved: true,
      })
      res.json({ count })
    } catch (error) {
      sendServerError(res, 'comment.error.countFailed', 'Failed to count comments', error, params)
    }
  })

  router.get('/comments/:commentId', async (req, res): Promise<void> => {
    const commentId = queryString(req.params.commentId)
    if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
    try {
      const comment = await getCommentById(commentId)
      if (!comment) return sendNotFound(res)
      const target = await authorizeStoredComment(comment, 'read', getUserId(res) ?? undefined)
      if (!target) return sendNotFound(res)
      res.json(comment)
    } catch (error) {
      sendServerError(res, 'comment.error.readFailed', 'Failed to read comment', error, {
        commentId,
      })
    }
  })

  router.put('/comments/:commentId', ...mutateRateLimit, async (req, res): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    const commentId = queryString(req.params.commentId)
    if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
    const parsed = await safeParseBody(updateSchema, req.body)
    if (parsed.kind === 'validation') {
      return sendValidationError(res, 'comment.error.validationFailed', parsed.issues)
    }
    if (parsed.kind === 'error') {
      return sendServerError(
        res,
        'comment.error.invalidSchema',
        'Comment validation schema threw an error',
        parsed.error,
        { commentId, userId },
      )
    }
    const checked = validateUpdateInvariants(parsed.data)
    if (!checked.ok) {
      return sendValidationError(res, 'comment.error.validationFailed', checked.issues)
    }
    const data = checked.data
    try {
      const existing = await getCommentById(commentId)
      if (!existing || !(await authorizeStoredComment(existing, 'read', userId))) {
        return sendNotFound(res)
      }
      if (existing.userId !== userId) {
        return sendForbidden(
          res,
          'comment.error.forbidden',
          'Only the comment author can edit this comment',
        )
      }
      const updated = await updateComment(commentId, userId, data)
      if (!updated) return sendNotFound(res)
      res.json(updated)
    } catch (error) {
      sendServerError(res, 'comment.error.updateFailed', 'Failed to update comment', error, {
        commentId,
        userId,
      })
    }
  })

  router.delete('/comments/:commentId', ...mutateRateLimit, async (req, res): Promise<void> => {
    const userId = getUserId(res)
    if (!userId) return sendUnauthorized(res)
    const commentId = queryString(req.params.commentId)
    if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
    try {
      const existing = await getCommentById(commentId)
      const target = existing ? await authorizeStoredComment(existing, 'read', userId) : null
      if (!existing || !target) {
        return sendNotFound(res)
      }
      const isCommentAuthor = existing.userId !== null && existing.userId === userId
      const canModerate =
        isCommentAuthor ||
        (await canAccess(target.resourceType, target.resourceId, 'moderate', userId))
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

  router.get('/comments/:commentId/replies', async (req, res): Promise<void> => {
    const commentId = queryString(req.params.commentId)
    if (!commentId) return sendError(res, 400, 'comment.error.missingId', 'Comment ID is required')
    try {
      const parent = await getCommentById(commentId)
      if (!parent || !(await authorizeStoredComment(parent, 'read', getUserId(res) ?? undefined))) {
        return sendNotFound(res)
      }
      res.json(
        await getReplies(commentId, {
          limit: queryLimit(req.query.limit, maxLimit) ?? defaultLimit,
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

  return router
}
