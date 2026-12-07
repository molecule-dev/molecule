import { type RequestHandler, Router } from 'express'

import type { MoleculeRequestHandler } from '@molecule/api-resource'

import { mountFirmwareRoutes } from './mount.js'

/** Device credential middleware supplied by an Express application. */
export type DeviceTokenMiddleware = RequestHandler

/**
 * Creates an Express router for the firmware resource.
 * @param opts - Device authorization middleware.
 * @returns The populated Express router.
 */
export function createFirmwareRouter(opts: { requireDeviceToken: DeviceTokenMiddleware }): Router {
  const router = Router()
  mountFirmwareRoutes(router, {
    requireDeviceToken: opts.requireDeviceToken as MoleculeRequestHandler,
  })
  return router
}
