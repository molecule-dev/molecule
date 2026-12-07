import { Router } from 'express'

import { mountJournalEntryRoutes } from './mount.js'

/**
 * Creates an Express router for the journal entry resource.
 * @returns The populated Express router.
 */
export function createJournalEntryRouter(): Router {
  const router = Router()
  mountJournalEntryRoutes(router)
  return router
}
