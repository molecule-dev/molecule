/**
 * Handler for releasing a stock reservation.
 *
 * @module
 */

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { settle } from './settle.js'

/**
 * Releases a stock reservation, returning the reserved quantity to available stock.
 * @param req - The request with `reservationId` param.
 * @param res - The response object.
 */
export async function release(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  await settle(req.params.reservationId, res, false)
}
