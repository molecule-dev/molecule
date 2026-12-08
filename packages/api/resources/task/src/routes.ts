import { Router } from 'express'

import { mountTaskRoutes } from './mount.js'

/**
 * Creates an Express router for the task resource.
 * @returns The populated Express router.
 */
export function createTaskRouter(): Router {
  const router = Router()
  mountTaskRoutes(router)
  return router
}

/** Default Express router for the task resource. */
export const taskRouter = createTaskRouter()
