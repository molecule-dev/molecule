import { clearCaches, state } from './state.js'
import type { Auth0Settings } from './types.js'

/**
 * Explicitly sets (part of) the Auth0 connection settings, overriding the
 * corresponding environment-variable fallbacks.
 *
 * Merges with any previously configured settings, so it can be called with
 * just the piece that changed (e.g. only `clientSecret` once the user connects
 * it). Drops the cached signing keys and Management API token so the next
 * call reflects the new settings. Use `resetAuth0()` for a full clean slate.
 *
 * @param settings - The settings to set; fields left out keep their current value.
 */
export const configureAuth0 = (settings: Auth0Settings): void => {
  state.settings = { ...state.settings, ...settings }
  clearCaches()
}
