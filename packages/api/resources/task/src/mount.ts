/**
 * Express router mounting all task CRUD endpoints.
 *
 * Routes (relative to mount point, e.g. `/tasks`):
 * - `GET    /`        — list tasks for caller
 * - `GET    /:id`     — single task by id
 * - `POST   /`        — create
 * - `PUT    /:id`     — update (partial)
 * - `DELETE /:id`     — delete
 * - `POST   /reorder` — bulk position update
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { validateBody, validateQuery } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getParamId, requireUser } from '@molecule/api-resource'

import {
  createTaskForOwner,
  deleteTaskForOwner,
  getTaskForOwner,
  listTasksForOwner,
  reorderTasksForOwner,
  updateTaskForOwner,
} from './service.js'
import {
  reorderSchema,
  taskCreateSchema,
  taskListQuerySchema,
  taskUpdateSchema,
} from './validation.js'

/**
 * Mounts the resource's canonical task HTTP routes.
 * @param router - The resource router.
 */
export function mountTaskRoutes(router: MoleculeRouter): void {
  router.get(
    '/',
    validateQuery(taskListQuerySchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const ownerId = requireUser(res)
      if (!ownerId) return
      const q = req.query as Record<string, unknown>
      const tasks = await listTasksForOwner(ownerId, {
        parent_id: typeof q.parent_id === 'string' ? q.parent_id : undefined,
        completed: typeof q.completed === 'boolean' ? q.completed : undefined,
        due_date: typeof q.due_date === 'string' ? q.due_date : undefined,
        filter: q.filter === 'today' || q.filter === 'upcoming' ? q.filter : undefined,
        limit: typeof q.limit === 'number' ? q.limit : undefined,
        offset: typeof q.offset === 'number' ? q.offset : undefined,
      })
      res.json(tasks)
    },
  )

  router.post(
    '/reorder',
    validateBody(reorderSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const ownerId = requireUser(res)
      if (!ownerId) return
      const body = req.body as { tasks: Array<{ id: string; position: number }> }
      const updated = await reorderTasksForOwner(ownerId, body.tasks)
      res.json({ updated })
    },
  )

  router.get('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const ownerId = requireUser(res)
    if (!ownerId) return
    const task = await getTaskForOwner(getParamId(req), ownerId)
    if (!task) {
      res
        .status(404)
        .json({ error: t('task.notFound', undefined, { defaultValue: 'Task not found' }) })
      return
    }
    res.json(task)
  })

  router.post(
    '/',
    validateBody(taskCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const ownerId = requireUser(res)
      if (!ownerId) return
      const body = req.body as Parameters<typeof createTaskForOwner>[1]
      const task = await createTaskForOwner(ownerId, body)
      res.status(201).json(task)
    },
  )

  router.put(
    '/:id',
    validateBody(taskUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const ownerId = requireUser(res)
      if (!ownerId) return
      const task = await updateTaskForOwner(
        getParamId(req),
        ownerId,
        req.body as Parameters<typeof updateTaskForOwner>[2],
      )
      if (!task) {
        res
          .status(404)
          .json({ error: t('task.notFound', undefined, { defaultValue: 'Task not found' }) })
        return
      }
      res.json(task)
    },
  )

  router.delete('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const ownerId = requireUser(res)
    if (!ownerId) return
    const ok = await deleteTaskForOwner(getParamId(req), ownerId)
    if (!ok) {
      res
        .status(404)
        .json({ error: t('task.notFound', undefined, { defaultValue: 'Task not found' }) })
      return
    }
    res.status(204).end()
  })
}
