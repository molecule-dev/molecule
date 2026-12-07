import { Router } from 'express'

import { mountReadingsRoutes } from './mount.js'

/**
 * Creates an Express router for the readings resource.
 * @returns The populated Express router.
 */
export function createReadingsRouter(): Router {
  const router = Router()
  mountReadingsRoutes(router)
  return router
}
