/**
 * Express router for event types + availability.
 *
 * Public routes (no auth):
 * - `GET /by-slug/:slug` — fetch published event-type by slug
 * - `GET /by-slug/:slug/availability?date=YYYY-MM-DD` — slot generation
 *
 * Authed routes (host operating their catalog):
 * - `GET /` / `POST /` / `GET /:id` / `PUT /:id` / `DELETE /:id`
 * - `GET /availability/rules` — list host's availability rules
 * - `PUT /availability/rules` — replace all rules for host
 *
 * @module
 */

import { t } from '@molecule/api-i18n'
import { validateBody, validateQuery } from '@molecule/api-middleware-validation'
import type { MoleculeRequest, MoleculeResponse, MoleculeRouter } from '@molecule/api-resource'
import { getParamId, requireUser } from '@molecule/api-resource'

import {
  createEventTypeForOwner,
  deleteEventTypeForOwner,
  generateSlots,
  getEventTypeBySlug,
  getEventTypeForOwner,
  listAvailabilityRulesForUser,
  listEventTypesForOwner,
  setAvailabilityRulesForUser,
  updateEventTypeForOwner,
} from './service.js'
import type { EventTypeRow } from './types.js'
import {
  availabilityQuerySchema,
  availabilityRuleSchema,
  eventTypeCreateSchema,
  eventTypeUpdateSchema,
} from './validation.js'

/** Returns true when a database error indicates a unique constraint violation (duplicate slug). */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  return (
    code === '23505' ||
    (typeof message === 'string' && /duplicate key|unique constraint/i.test(message))
  )
}

/**
 * Mounts the resource's canonical event type HTTP routes.
 * @param router - The resource router.
 */
export function mountEventTypeRoutes(router: MoleculeRouter): void {
  // Public — by slug
  router.get('/by-slug/:slug', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const slug = req.params.slug as string
    const et = await getEventTypeBySlug(slug)
    if (!et) {
      res.status(404).json({
        error: t('eventType.notFound', undefined, { defaultValue: 'Event type not found' }),
      })
      return
    }
    res.json({ eventType: et })
  })

  router.get(
    '/by-slug/:slug/availability',
    validateQuery(availabilityQuerySchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const slug = req.params.slug as string
      const et = await getEventTypeBySlug(slug)
      if (!et) {
        res.status(404).json({
          error: t('eventType.notFound', undefined, { defaultValue: 'Event type not found' }),
        })
        return
      }
      const date = (req.query.date as string) ?? new Date().toISOString().slice(0, 10)
      const rules = await listAvailabilityRulesForUser(et.owner_id)
      const slots = generateSlots({
        date,
        durationMinutes: et.duration_minutes,
        bufferBeforeMinutes: et.buffer_before_minutes,
        bufferAfterMinutes: et.buffer_after_minutes,
        rules,
      })
      res.json({ slots, duration_minutes: et.duration_minutes })
    },
  )

  // Authed — catalog
  router.get('/availability/rules', async (_req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    res.json(await listAvailabilityRulesForUser(userId))
  })

  router.put(
    '/availability/rules',
    validateBody(availabilityRuleSchema.array()),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      const rules = req.body as Parameters<typeof setAvailabilityRulesForUser>[1]
      res.json(await setAvailabilityRulesForUser(userId, rules))
    },
  )

  router.get('/', async (_req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    res.json(await listEventTypesForOwner(userId, { include_inactive: true }))
  })

  router.post(
    '/',
    validateBody(eventTypeCreateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      try {
        res
          .status(201)
          .json(
            await createEventTypeForOwner(
              userId,
              req.body as Parameters<typeof createEventTypeForOwner>[1],
            ),
          )
      } catch (error) {
        if (isUniqueViolation(error)) {
          res.status(409).json({ error: 'An event type with this slug already exists' })
          return
        }
        throw error
      }
    },
  )

  router.get('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const et = await getEventTypeForOwner(getParamId(req), userId)
    if (!et) {
      res.status(404).json({
        error: t('eventType.notFound', undefined, { defaultValue: 'Event type not found' }),
      })
      return
    }
    res.json(et)
  })

  router.put(
    '/:id',
    validateBody(eventTypeUpdateSchema),
    async (req: MoleculeRequest, res: MoleculeResponse) => {
      const userId = requireUser(res)
      if (!userId) return
      try {
        const et = await updateEventTypeForOwner(
          getParamId(req),
          userId,
          req.body as Partial<EventTypeRow>,
        )
        if (!et) {
          res.status(404).json({
            error: t('eventType.notFound', undefined, { defaultValue: 'Event type not found' }),
          })
          return
        }
        res.json(et)
      } catch (error) {
        if (isUniqueViolation(error)) {
          res.status(409).json({ error: 'An event type with this slug already exists' })
          return
        }
        throw error
      }
    },
  )

  router.delete('/:id', async (req: MoleculeRequest, res: MoleculeResponse) => {
    const userId = requireUser(res)
    if (!userId) return
    const ok = await deleteEventTypeForOwner(getParamId(req), userId)
    if (!ok) {
      res.status(404).json({
        error: t('eventType.notFound', undefined, { defaultValue: 'Event type not found' }),
      })
      return
    }
    res.status(204).end()
  })
}
