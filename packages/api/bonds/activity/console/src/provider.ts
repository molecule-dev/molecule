/**
 * Console activity sink for molecule.dev.
 *
 * Logs activity metadata via `@molecule/api-logger`. This is
 * the default/fallback sink for standalone scaffolded apps that run without a
 * molecule.dev IDE — the capture still works locally, it is just logged to the
 * console rather than streamed to an Activity panel.
 *
 * @module
 */

import type { ActivityEvent, ActivitySink } from '@molecule/api-activity'
import { logger } from '@molecule/api-logger'

/**
 * Creates a console activity sink that logs each event via the bonded logger.
 *
 * @returns An {@link ActivitySink} that logs events and never throws.
 */
export function createConsoleSink(): ActivitySink {
  return {
    async record(event: ActivityEvent): Promise<void> {
      const { id, type, status, timestamp } = event
      const message = `[activity] ${type} ${status}`
      try {
        logger.info(message, { id, type, status, timestamp })
      } catch (_error) {
        // The provider or event may contain private values. Keep fallback diagnostics generic.
        try {
          console.warn('Activity logger failed.')
          console.info(message)
        } catch (_consoleError) {
          // Activity recording is best-effort, including when the console is unavailable.
        }
      }
    },
  }
}

/** Default console activity sink instance. */
export const provider: ActivitySink = createConsoleSink()
