import { t } from '@molecule/api-i18n'
import { validateBody } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getParamId, requireUser } from '@molecule/api-resource'

import {
  createActionItem,
  createMeetingForOwner,
  deleteActionItem,
  deleteMeetingForOwner,
  getMeetingForOwner,
  listActionItems,
  listMeetingsForOwner,
  updateActionItem,
  updateMeetingForOwner,
} from './service.js'
import type { ActionItemRow, MeetingRow } from './types.js'
import {
  actionItemCreateSchema,
  actionItemUpdateSchema,
  meetingCreateSchema,
  meetingUpdateSchema,
} from './validation.js'

const resourceId = z.guid()

/**
 * Reads a UUID route parameter before sending it to a database.
 * @param req - The incoming request.
 * @param name - Optional parameter name.
 * @returns The UUID if the parameter is valid.
 */
function validParamId(req: MoleculeRequest, name?: string): string | undefined {
  const id = resourceId.safeParse(getParamId(req, name))
  return id.success ? id.data : undefined
}

/**
 * Mounts the resource's canonical meeting HTTP routes.
 * @param router - The resource router.
 */
export function mountMeetingRoutes(router: MoleculeRouter): void {
  router.get('/', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const q = req.query as Record<string, unknown>
    res.json(
      await listMeetingsForOwner(userId, {
        status:
          typeof q.status === 'string'
            ? (q.status as 'scheduled' | 'in_progress' | 'completed' | 'cancelled')
            : undefined,
        page: typeof q.page === 'string' ? Number(q.page) : undefined,
        limit: typeof q.limit === 'string' ? Number(q.limit) : undefined,
      }),
    )
  })

  router.post(
    '/',
    validateBody(meetingCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      res
        .status(201)
        .json(
          await createMeetingForOwner(
            userId,
            req.body as Parameters<typeof createMeetingForOwner>[1],
          ),
        )
    },
  )

  router.get('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const id = validParamId(req)
    const m = id && (await getMeetingForOwner(id, userId))
    if (!m) {
      res
        .status(404)
        .json({ error: t('meeting.notFound', undefined, { defaultValue: 'Meeting not found' }) })
      return
    }
    res.json(m)
  })

  router.put(
    '/:id',
    validateBody(meetingUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const id = validParamId(req)
      const m = id && (await updateMeetingForOwner(id, userId, req.body as Partial<MeetingRow>))
      if (!m) {
        res
          .status(404)
          .json({ error: t('meeting.notFound', undefined, { defaultValue: 'Meeting not found' }) })
        return
      }
      res.json(m)
    },
  )

  router.delete('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const id = validParamId(req)
    const ok = id && (await deleteMeetingForOwner(id, userId))
    if (!ok) {
      res
        .status(404)
        .json({ error: t('meeting.notFound', undefined, { defaultValue: 'Meeting not found' }) })
      return
    }
    res.status(204).end()
  })

  // Action items
  router.get('/:id/action-items', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const id = validParamId(req)
    const items = id ? await listActionItems(id, userId) : null
    if (items === null) {
      res
        .status(404)
        .json({ error: t('meeting.notFound', undefined, { defaultValue: 'Meeting not found' }) })
      return
    }
    res.json(items)
  })

  router.post(
    '/:id/action-items',
    validateBody(actionItemCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const id = validParamId(req)
      const item =
        id &&
        (await createActionItem(id, userId, req.body as Parameters<typeof createActionItem>[2]))
      if (!item) {
        res
          .status(404)
          .json({ error: t('meeting.notFound', undefined, { defaultValue: 'Meeting not found' }) })
        return
      }
      res.status(201).json(item)
    },
  )

  router.put(
    '/:id/action-items/:itemId',
    validateBody(actionItemUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const id = validParamId(req)
      const itemId = validParamId(req, 'itemId')
      const item =
        id &&
        itemId &&
        (await updateActionItem(itemId, id, userId, req.body as Partial<ActionItemRow>))
      if (!item) {
        res.status(404).json({
          error: t('actionItem.notFound', undefined, { defaultValue: 'Action item not found' }),
        })
        return
      }
      res.json(item)
    },
  )

  router.delete(
    '/:id/action-items/:itemId',
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const id = validParamId(req)
      const itemId = validParamId(req, 'itemId')
      const ok = id && itemId && (await deleteActionItem(itemId, id, userId))
      if (!ok) {
        res.status(404).json({
          error: t('actionItem.notFound', undefined, { defaultValue: 'Action item not found' }),
        })
        return
      }
      res.status(204).end()
    },
  )
}
import { z } from 'zod'
