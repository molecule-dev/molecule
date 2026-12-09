import { getAnalytics } from '@molecule/api-bond'
import { updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { ensureProjectAccess } from '../authorizers/authUser.js'
import { decodeConversation, findConversation, withProjectConversation } from '../storage.js'
import type { AIContext, Conversation } from '../types.js'

const analytics = getAnalytics()

/**
 * Updates a conversation's AI context (system prompt, model, tool state).
 * @param req - The request object.
 * @param res - The response object.
 */
export async function update(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // Defense-in-depth: fail closed even if a route middleware was dropped, so a
  // non-owner can never mutate another tenant's conversation context (IDOR).
  if (!(await ensureProjectAccess(req, res))) {
    return
  }

  const projectId = req.params.projectId as string
  const { aiContext } = (req.body ?? {}) as { aiContext?: AIContext }
  if (
    aiContext !== undefined &&
    (!aiContext || typeof aiContext !== 'object' || Array.isArray(aiContext))
  ) {
    res
      .status(400)
      .json({ error: 'Invalid AI context', errorKey: 'conversation.error.invalidContext' })
    return
  }

  try {
    const conversation = await withProjectConversation(projectId, async () => {
      const current = await findConversation(projectId)
      if (!current) return null
      const data = {
        updatedAt: new Date().toISOString(),
        ...(aiContext === undefined ? {} : { aiContext: JSON.stringify(aiContext) }),
      }
      const result = await updateById<Conversation>('conversations', current.id, data)
      return result.data ? decodeConversation(result.data) : null
    })

    if (!conversation) {
      res
        .status(404)
        .json({
          error: t('conversation.error.notFound', undefined, {
            defaultValue: 'No conversation found',
          }),
          errorKey: 'conversation.error.notFound',
        })
      return
    }

    analytics
      .track({
        name: 'conversation.context_updated',
        properties: { projectId, conversationId: conversation.id },
      })
      .catch((error) => {
        logger.debug('conversation.context_updated analytics track failed', {
          error,
          projectId,
          conversationId: conversation.id,
        })
      })
    res.json(conversation)
  } catch (error) {
    logger.error('Failed to update conversation', { projectId, error })
    res.status(500).json({
      error: t('conversation.error.updateFailed', undefined, {
        defaultValue: 'Failed to update conversation',
      }),
      errorKey: 'conversation.error.updateFailed',
    })
  }
}
