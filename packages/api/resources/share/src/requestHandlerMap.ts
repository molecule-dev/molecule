/**
 * Maps route handler names to their implementations.
 *
 * @module
 */

import {
  authenticateResourceRoute,
  type MoleculeRequestHandler,
  rateLimitResourceRoute,
} from '@molecule/api-resource'

import { list } from './handlers/list.js'
import { listLinks } from './handlers/listLinks.js'
import { read } from './handlers/read.js'
import { resolveLink } from './handlers/resolveLink.js'

const limitResolution = rateLimitResourceRoute('share:resolve-link')
const rateLimitResolveLink: MoleculeRequestHandler = (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  return limitResolution(req, res, next)
}

/**
 * Handler map for the auto-mountable resource-share routes (see `routes.ts`).
 * It contains the four route handlers and their middleware.
 *
 * SECURITY: all five mutating handlers — the `create` / `update` / `del` grant
 * handlers AND the `createLink` / `revokeLink` public-link handlers — are
 * deliberately absent, because the share table cannot know who owns an
 * arbitrary resource, so none of them may be auto-mounted. Import them directly
 * from `@molecule/api-resource-share` and mount each behind your own
 * resource-ownership gate (plus a `setShareAdminAuthorizer` registration; the
 * handlers also default-DENY on their own until one is registered).
 */
export const requestHandlerMap = {
  list,
  read,
  listLinks,
  resolveLink,
  authenticate: authenticateResourceRoute,
  rateLimitResolveLink,
} as const
