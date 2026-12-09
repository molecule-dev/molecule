/**
 * Handler for confirming a stock reservation (permanently removing from stock).
 *
 * @module
 */

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { settle } from './settle.js'

/**
 * Confirms a reservation, permanently removing the reserved quantity from total stock.
 * @param req - The request with `reservationId` param.
 * @param res - The response object.
 */
export async function confirm(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  await settle(req.params.reservationId, res, true)
}
