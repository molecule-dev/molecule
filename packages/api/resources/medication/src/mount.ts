import { t } from '@molecule/api-i18n'
import { validateBody } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getParamId, requireUser } from '@molecule/api-resource'

import { isValidDateInput } from './dateValidation.js'
import {
  adherenceRate,
  createMedicationForOwner,
  deleteMedicationForOwner,
  getMedicationForOwner,
  listLogs,
  listMedicationsForOwner,
  logDose,
  updateMedicationForOwner,
} from './service.js'
import type { MedicationRow } from './types.js'
import { logCreateSchema, medicationCreateSchema, medicationUpdateSchema } from './validation.js'

/**
 * Mounts the resource's canonical medication HTTP routes.
 * @param router - The resource router.
 */
export function mountMedicationRoutes(router: MoleculeRouter): void {
  router.get('/', async (_req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    res.json(await listMedicationsForOwner(userId, { include_inactive: true }))
  })

  router.post(
    '/',
    validateBody(medicationCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      res
        .status(201)
        .json(
          await createMedicationForOwner(
            userId,
            req.body as Parameters<typeof createMedicationForOwner>[1],
          ),
        )
    },
  )

  router.get('/adherence', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    if (
      (req.query.from !== undefined &&
        (typeof req.query.from !== 'string' || !isValidDateInput(req.query.from))) ||
      (req.query.to !== undefined &&
        (typeof req.query.to !== 'string' || !isValidDateInput(req.query.to)))
    ) {
      res.status(400).json({
        error: t('resource.error.badRequest', undefined, {
          defaultValue: 'Bad request.',
        }),
        errorKey: 'resource.error.badRequest',
      })
      return
    }
    const from =
      (req.query.from as string) ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const to = (req.query.to as string) ?? new Date().toISOString()
    res.json(await adherenceRate(userId, from, to))
  })

  router.get('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const m = await getMedicationForOwner(getParamId(req), userId)
    if (!m) {
      res.status(404).json({
        error: t('medication.notFound', undefined, { defaultValue: 'Medication not found' }),
      })
      return
    }
    res.json(m)
  })

  router.put(
    '/:id',
    validateBody(medicationUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const m = await updateMedicationForOwner(
        getParamId(req),
        userId,
        req.body as Partial<MedicationRow>,
      )
      if (!m) {
        res.status(404).json({
          error: t('medication.notFound', undefined, { defaultValue: 'Medication not found' }),
        })
        return
      }
      res.json(m)
    },
  )

  router.delete('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const ok = await deleteMedicationForOwner(getParamId(req), userId)
    if (!ok) {
      res.status(404).json({
        error: t('medication.notFound', undefined, { defaultValue: 'Medication not found' }),
      })
      return
    }
    res.status(204).end()
  })

  router.get('/:id/logs', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    if (
      (req.query.from !== undefined &&
        (typeof req.query.from !== 'string' || !isValidDateInput(req.query.from))) ||
      (req.query.to !== undefined &&
        (typeof req.query.to !== 'string' || !isValidDateInput(req.query.to)))
    ) {
      res.status(400).json({
        error: t('resource.error.badRequest', undefined, {
          defaultValue: 'Bad request.',
        }),
        errorKey: 'resource.error.badRequest',
      })
      return
    }
    const logs = await listLogs(getParamId(req), userId, {
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
    })
    if (logs === null) {
      res.status(404).json({
        error: t('medication.notFound', undefined, { defaultValue: 'Medication not found' }),
      })
      return
    }
    res.json(logs)
  })

  router.post(
    '/:id/logs',
    validateBody(logCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const log = await logDose(getParamId(req), userId, req.body as Parameters<typeof logDose>[2])
      if (!log) {
        res.status(404).json({
          error: t('medication.notFound', undefined, { defaultValue: 'Medication not found' }),
        })
        return
      }
      res.status(201).json(log)
    },
  )
}
