import { Router } from 'express'

import { mountMeetingRoutes } from './mount.js'

/**
 * Creates an Express router for the meeting resource.
 * @returns The populated Express router.
 */
export function createMeetingRouter(): Router {
  const router = Router()
  mountMeetingRoutes(router)
  return router
}
