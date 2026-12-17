/**
 * Explicit configuration of the Clerk external-auth bond.
 *
 * @module
 */

import { state } from './state.js'
import type { ClerkSettings } from './types.js'

/**
 * Explicitly sets (part of) the Clerk settings, overriding the corresponding environment
 * variables. This is also the only way to set what has no environment variable:
 * `authorizedParties` (set it in production), `issuer`, `clockSkewSeconds` and
 * `acceptPendingSessions`.
 *
 * Merges with any previously configured settings, so it can be called with just the piece that
 * changed (e.g. only `secretKey` once the user connects it). Drops the cached signing keys and
 * looked-up users so the next call reflects the new settings. Use `resetClerk()` for a full clean
 * slate.
 *
 * @param settings - The settings to set; fields left out keep their current value.
 */
export const configureClerk = (settings: ClerkSettings): void => {
  state.settings = { ...state.settings, ...settings }
  state.jwks.clear()
  state.users.clear()
}

/**
 * Test hook: clears the cached signing keys and users AND any settings set via
 * `configureClerk()`, returning the module to its pristine state. The next call re-reads the
 * environment from scratch.
 */
export const resetClerk = (): void => {
  state.settings = {}
  state.jwks.clear()
  state.users.clear()
}
