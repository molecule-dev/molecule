import { state } from './state.js'
import type { FirebaseSettings } from './types.js'

/**
 * Explicitly sets (part of) the Firebase connection settings, overriding the
 * corresponding environment-variable fallbacks.
 *
 * Merges with any previously configured settings, so it can be called with
 * just the piece that changed (e.g. only `webApiKey` once the user connects
 * it). Drops the cached signing keys so the next verification reflects the
 * new settings. Use `resetFirebase()` for a full clean slate.
 *
 * @param settings - The settings to set; omitted fields keep their current value.
 */
export const configureFirebase = (settings: FirebaseSettings): void => {
  state.settings = { ...state.settings, ...settings }
  state.keyCache = null
  state.keyRequest = null
  state.warnedProjectMismatch = false
}
