import { Router } from 'express'

import { mountWikiPageRoutes } from './mount.js'

/**
 * Creates an Express router for the wiki page resource.
 * @returns The populated Express router.
 */
export function createWikiPageRouter(): Router {
  const router = Router()
  mountWikiPageRoutes(router)
  return router
}
