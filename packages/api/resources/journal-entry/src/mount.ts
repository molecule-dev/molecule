/**
 * Express router factory for the journal-entry resource. Mount at any
 * path (e.g. `/api/journal`).
 *
 * @module
 */

import type { z } from 'zod'

import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import { validateBody, validateParams } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getUserId, idParamSchema } from '@molecule/api-resource'

import {
  computeStreak,
  createEntryForOwner,
  deleteEntryForOwner,
  exportEntries,
  formatExport,
  getEntryForOwner,
  listEntriesForOwner,
  updateEntryForOwner,
} from './service.js'
import { createEntrySchema, updateEntrySchema } from './validation.js'

const EXPORT_FORMATS = ['json', 'csv', 'txt'] as const
type ExportFormat = (typeof EXPORT_FORMATS)[number]

/** Returns a 401 Unauthorized JSON response. */
function unauthorized(res: MoleculeResponse): void {
  return res
    .status(401)
    .json({ error: t('auth.unauthorized', undefined, { defaultValue: 'Unauthorized' }) })
}

/** Returns a 404 Not Found JSON response for a missing journal entry. */
function notFound(res: MoleculeResponse): void {
  return res.status(404).json({
    error: t('journal.notFound', undefined, { defaultValue: 'Journal entry not found' }),
  })
}

/** Returns a 500 Internal Server Error JSON response. */
function internalError(res: MoleculeResponse): void {
  return res.status(500).json({
    error: t('errors.internalServer', undefined, { defaultValue: 'Internal server error' }),
  })
}

/**
 * Mounts the resource's canonical journal entry HTTP routes.
 * @param router - The resource router.
 */
export function mountJournalEntryRoutes(router: MoleculeRouter): void {
  router.get('/entries', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = getUserId(res)
    if (!userId) return unauthorized(res)
    try {
      const parsedLimit = Number(req.query.limit)
      const limit = Number.isFinite(parsedLimit)
        ? Math.max(1, Math.min(200, Math.floor(parsedLimit)))
        : 100
      res.json(await listEntriesForOwner(userId, limit))
    } catch (error) {
      logger.error('listEntriesForOwner failed', { error })
      internalError(res)
    }
  })

  router.get(
    '/entries/:id',
    validateParams(idParamSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = getUserId(res)
      if (!userId) return unauthorized(res)
      try {
        const entry = await getEntryForOwner(userId, String(req.params.id))
        if (!entry) return notFound(res)
        res.json(entry)
      } catch (error) {
        logger.error('getEntryForOwner failed', { error })
        internalError(res)
      }
    },
  )

  router.post('/entries', validateBody(createEntrySchema), async (req, res) => {
    const userId = getUserId(res)
    if (!userId) return unauthorized(res)
    try {
      const body = req.body as z.infer<typeof createEntrySchema>
      const created = await createEntryForOwner(userId, body)
      if (!created) return internalError(res)
      res.status(201).json(created)
    } catch (error) {
      logger.error('createEntryForOwner failed', { error })
      internalError(res)
    }
  })

  router.put(
    '/entries/:id',
    validateParams(idParamSchema),
    validateBody(updateEntrySchema),
    async (req, res) => {
      const userId = getUserId(res)
      if (!userId) return unauthorized(res)
      try {
        const body = req.body as z.infer<typeof updateEntrySchema>
        const updated = await updateEntryForOwner(userId, String(req.params.id), body)
        if (!updated) return notFound(res)
        res.json(updated)
      } catch (error) {
        logger.error('updateEntryForOwner failed', { error })
        internalError(res)
      }
    },
  )

  router.delete(
    '/entries/:id',
    validateParams(idParamSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = getUserId(res)
      if (!userId) return unauthorized(res)
      try {
        const ok = await deleteEntryForOwner(userId, String(req.params.id))
        if (!ok) return notFound(res)
        res.status(204).end()
      } catch (error) {
        logger.error('deleteEntryForOwner failed', { error })
        internalError(res)
      }
    },
  )

  router.get('/streak', async (_req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = getUserId(res)
    if (!userId) return unauthorized(res)
    try {
      res.json({ streak: await computeStreak(userId) })
    } catch (error) {
      logger.error('computeStreak failed', { error })
      internalError(res)
    }
  })

  router.get('/export/:format', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = getUserId(res)
    if (!userId) return unauthorized(res)
    try {
      const format = String(req.params.format).toLowerCase() as ExportFormat
      if (!EXPORT_FORMATS.includes(format)) {
        return res.status(400).json({
          error: t('journal.invalidExportFormat', undefined, {
            defaultValue: 'Unsupported export format.',
          }),
        })
      }
      const records = await exportEntries(userId)
      const { contentType, body } = formatExport(records, format)
      const stamp = new Date().toISOString().slice(0, 10)
      res.setHeader('Content-Type', contentType)
      res.setHeader('Content-Disposition', `attachment; filename="journal-${stamp}.${format}"`)
      res.end(body)
    } catch (error) {
      logger.error('exportEntries failed', { error })
      internalError(res)
    }
  })
}
