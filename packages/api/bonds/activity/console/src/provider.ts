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

import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { ActivityEvent, ActivitySink } from '@molecule/api-activity'
import { logger } from '@molecule/api-logger'

/**
 * Options for {@link createConsoleSink}.
 */
export interface ConsoleSinkOptions {
  /**
   * When `true`, include `recipient`, `summary`, `payload`, and `result` fields
   * in the logged metadata for local development readability (for example,
   * inspecting verification links or captured mail without attaching an IDE).
   * Defaults to `false` so private payloads stay omitted unless explicitly opted in.
   */
  showPayload?: boolean

  /**
   * Optional JSONL file path to append each recorded event to (mode `0o600`),
   * useful for local dev tools and test harnesses inspecting captured outbound
   * activity. Refused when `NODE_ENV === 'production'` so production events are
   * never written to local disk.
   */
  filePath?: string
}

/**
 * Creates a console activity sink that logs each event via the bonded logger.
 *
 * @param options - Optional development visibility and JSONL file-capture settings.
 * @returns An {@link ActivitySink} that logs events and never throws.
 * @throws {Error} When `options.filePath` is set while `NODE_ENV === 'production'`.
 */
export function createConsoleSink(options?: ConsoleSinkOptions): ActivitySink {
  const showPayload = options?.showPayload === true
  const filePath = options?.filePath

  if (filePath && process.env.NODE_ENV === 'production') {
    throw new Error(
      '@molecule/api-activity-console: filePath capture is disabled when NODE_ENV is "production".',
    )
  }

  return {
    async record(event: ActivityEvent): Promise<void> {
      const { id, type, status, timestamp } = event
      const message = `[activity] ${type} ${status}`
      const meta: Record<string, unknown> = { id, type, status, timestamp }
      if (showPayload) {
        if (event.recipient !== undefined) meta.recipient = event.recipient
        if (event.summary !== undefined) meta.summary = event.summary
        if (event.payload !== undefined) meta.payload = event.payload
        if (event.result !== undefined) meta.result = event.result
      }
      try {
        logger.info(message, meta)
      } catch (_error) {
        // The provider or event may contain private values. Keep fallback diagnostics generic.
        try {
          console.warn('Activity logger failed.')
          console.info(message)
        } catch (_consoleError) {
          // Activity recording is best-effort, including when the console is unavailable.
        }
      }

      if (filePath) {
        try {
          await mkdir(dirname(filePath), { recursive: true })
          await appendFile(filePath, `${JSON.stringify(event)}\n`, { mode: 0o600 })
        } catch (fileError) {
          try {
            logger.warn('[activity] failed to write activity capture file', {
              filePath,
              error: fileError instanceof Error ? fileError.message : String(fileError),
            })
          } catch (_logError) {
            // Activity recording is best-effort; never throw if local disk capture fails.
          }
        }
      }
    },
  }
}

/** Default console activity sink instance. */
export const provider: ActivitySink = createConsoleSink()
