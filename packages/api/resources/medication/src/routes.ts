import { Router } from 'express'

import { mountMedicationRoutes } from './mount.js'

/**
 * Creates an Express router for the medication resource.
 * @returns The populated Express router.
 */
export function createMedicationRouter(): Router {
  const router = Router()
  mountMedicationRoutes(router)
  return router
}
