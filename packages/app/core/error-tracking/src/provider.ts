/**
 * Error tracking provider bond accessor, backed by `@molecule/app-bond`.
 *
 * Bond packages' providers are registered with `setProvider()` at startup;
 * `setProvider(p)` and `bond('error-tracking', p)` write the SAME registry
 * slot. Error tracking is optional: nothing here throws when no provider is
 * bonded, and the convenience functions in `error-tracking.ts` no-op instead.
 *
 * @module
 */

import { bond, get, isBonded } from '@molecule/app-bond'

import type { ErrorTrackingProvider } from './types.js'

const BOND_TYPE = 'error-tracking'

/**
 * Registers an error tracking provider as the active singleton.
 *
 * @param provider - The error tracking provider to bond.
 */
export const setProvider = (provider: ErrorTrackingProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded error tracking provider, or `null` when none is
 * bonded. Application code should call the convenience functions
 * (`captureException`, `captureMessage`, ...) instead, which never throw.
 *
 * @returns The bonded provider, or `null`.
 */
export const getProvider = (): ErrorTrackingProvider | null =>
  get<ErrorTrackingProvider>(BOND_TYPE) ?? null

/**
 * Checks whether an error tracking provider is bonded. This is the only
 * signal that separates "error tracking disabled" from "events are being
 * reported", because every convenience function silently no-ops when
 * unbonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => isBonded(BOND_TYPE)
