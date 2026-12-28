/**
 * List comment replies handler.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { canAccessCommentResource, hasResourceAccessPolicies } from '../authorizers/index.js'
import { getCommentById, getReplies } from '../service.js'

/** Upper bound for the list page size — an uncapped `limit` is a table-dump primitive (e.g. `?limit=999999999`). */
const MAX_LIST_LIMIT = 500

/**
 * Lists paginated replies to a comment.
 *
 * @param req - The request with `commentId` param.
 * @param res - The response object.
 */
export async function replies(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const { commentId } = req.params
  if (!commentId) {
    res.status(400).json({
      error: t('comment.error.missingId', undefined, { defaultValue: 'Comment ID is required' }),
      errorKey: 'comment.error.missingId',
    })
    return
  }

  const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, parseInt(req.query.limit as string, 10) || 20))
  const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0)

  const viewerId = (res.locals.session as { userId?: string } | undefined)?.userId

  try {
    const parent = await getCommentById(commentId)
    if (!parent) {
      if (hasResourceAccessPolicies()) {
        res.status(404).json({
          error: t('resource.error.notFound', undefined, { defaultValue: 'Not found.' }),
          errorKey: 'resource.error.notFound',
        })
        return
      }
    } else if (
      !(await canAccessCommentResource(parent.resourceType, parent.resourceId, 'read', viewerId))
    ) {
      res.status(404).json({
        error: t('resource.error.notFound', undefined, { defaultValue: 'Not found.' }),
        errorKey: 'resource.error.notFound',
      })
      return
    }
    const result = await getReplies(commentId, { limit, offset })
    res.json(result)
  } catch (error) {
    logger.error('Failed to list replies', { commentId, error })
    res.status(500).json({
      error: t('comment.error.repliesFailed', undefined, {
        defaultValue: 'Failed to list replies',
      }),
      errorKey: 'comment.error.repliesFailed',
    })
  }
}
