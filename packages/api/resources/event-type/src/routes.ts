import { Router } from 'express'

import { mountEventTypeRoutes } from './mount.js'

/**
 * Creates an Express router for the event type resource.
 * @returns The populated Express router.
 */
export function createEventTypeRouter(): Router {
  const router = Router()
  mountEventTypeRoutes(router)
  return router
}
