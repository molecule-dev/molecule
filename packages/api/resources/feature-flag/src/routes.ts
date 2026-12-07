import { Router } from 'express'

import { mountFeatureFlagRoutes } from './mount.js'

/**
 * Creates an Express router for the feature flag resource.
 * @returns The populated Express router.
 */
export function createFeatureFlagRouter(): Router {
  const router = Router()
  mountFeatureFlagRoutes(router)
  return router
}
