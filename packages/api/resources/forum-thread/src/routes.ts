import { Router } from 'express'

import { mountForumThreadRoutes } from './mount.js'

/**
 * Creates an Express router for the forum thread resource.
 * @param opts - Application moderation policy.
 * @returns The populated Express router.
 */
export function createForumThreadRouter(
  opts: Parameters<typeof mountForumThreadRoutes>[1] = {},
): Router {
  const router = Router()
  mountForumThreadRoutes(router, opts)
  return router
}
