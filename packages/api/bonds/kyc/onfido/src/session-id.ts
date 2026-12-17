/**
 * Molecule session ids for Onfido.
 *
 * A session id names the Onfido object behind it: `workflow_run:<id>` for an
 * Onfido Studio workflow run, `check:<id>` for a classic check. Status
 * lookups and webhook events use the same form, so a stored session id
 * always matches the `sessionId` of later webhook events.
 *
 * @module
 */

import type { OnfidoSessionKind, OnfidoSessionRef } from './types.js'

const KINDS: readonly OnfidoSessionKind[] = ['workflow_run', 'check']

/**
 * Builds the molecule session id for an Onfido object.
 *
 * @param kind - The Onfido object kind.
 * @param id - The raw Onfido id.
 * @returns The session id, e.g. `workflow_run:0a1b…`.
 */
export const formatOnfidoSessionId = (kind: OnfidoSessionKind, id: string): string =>
  `${kind}:${id}`

/**
 * Splits a molecule session id into the Onfido object kind and raw Onfido id
 * (the id the Onfido dashboard shows).
 *
 * @param sessionId - A `sessionId` returned by this bond.
 * @returns The kind and raw id.
 * @throws {TypeError} When the id was not created by this bond (no `workflow_run:` / `check:` prefix).
 */
export const parseOnfidoSessionId = (sessionId: string): OnfidoSessionRef => {
  const separator = sessionId.indexOf(':')
  const kind = KINDS.find((candidate) => candidate === sessionId.slice(0, separator))
  const id = sessionId.slice(separator + 1)
  if (separator === -1 || !kind || !id) {
    throw new TypeError(
      'Onfido session id must be a sessionId returned by @molecule/api-kyc-onfido (workflow_run:<id> or check:<id>)',
    )
  }
  return { kind, id }
}
