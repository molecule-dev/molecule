import { Router } from 'express'

import { mountInvoiceRoutes } from './mount.js'

/**
 * Creates an Express router for the invoice resource.
 * @returns The populated Express router.
 */
export function createInvoiceRouter(): Router {
  const router = Router()
  mountInvoiceRoutes(router)
  return router
}
