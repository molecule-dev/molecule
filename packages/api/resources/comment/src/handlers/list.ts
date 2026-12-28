/**
 * List comments handler.
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { authorizeCommentResource } from '../authorizers/index.js'
import { getCommentsByResource } from '../service.js'

/** Upper bound for the list page size — an uncapped `limit` is a table-dump primitive (e.g. `?limit=999999999`). */
const MAX_LIST_LIMIT = 500

/**
 * Lists paginated top-level comments for a resource.
 *
 * @param req - The request with `resourceType` and `resourceId` params.
 * @param res - The response object.
 */
export async function list(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const { resourceType, resourceId } = req.params
  if (!resourceType || !resourceId) {
    res.status(400).json({
      error: t('comment.error.missingResource', undefined, {
        defaultValue: 'Resource type and ID are required',
      }),
      errorKey: 'comment.error.missingResource',
    })
    return
  }

  const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, parseInt(req.query.limit as string, 10) || 20))
  const offset = Math.max(0, parseInt(req.query.offset as string, 10) || 0)

  const viewerId = (res.locals.session as { userId?: string } | undefined)?.userId

  try {
    const target = await authorizeCommentResource(resourceType, resourceId, 'read', viewerId)
    if (!target) {
      res.status(404).json({
        error: t('resource.error.notFound', undefined, { defaultValue: 'Not found.' }),
        errorKey: 'resource.error.notFound',
      })
      return
    }
    const result = await getCommentsByResource(target.resourceType, target.resourceId, {
      limit,
      offset,
      resolved: true,
    })
    res.json(result)
  } catch (error) {
    logger.error('Failed to list comments', { resourceType, resourceId, error })
    res.status(500).json({
      error: t('comment.error.listFailed', undefined, {
        defaultValue: 'Failed to list comments',
      }),
      errorKey: 'comment.error.listFailed',
    })
  }
}
