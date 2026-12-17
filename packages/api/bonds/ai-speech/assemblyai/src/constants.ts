/**
 * AssemblyAI speech provider defaults.
 *
 * @module
 */

/** AssemblyAI's REST API base URL (v2). Override with `ASSEMBLYAI_BASE_URL` or `config.baseUrl`. */
export const ASSEMBLYAI_DEFAULT_BASE_URL = 'https://api.assemblyai.com/v2'

/** Milliseconds between transcript status polls when `config.pollIntervalMs` is not set. */
export const ASSEMBLYAI_DEFAULT_POLL_INTERVAL_MS = 3_000

/** Longest a whole call (upload, queueing, processing) may take when `config.timeoutMs` is not set: 10 minutes. */
export const ASSEMBLYAI_DEFAULT_TIMEOUT_MS = 600_000

/** Retries for a rate-limited or unavailable response when `config.maxRetries` is not set. */
export const ASSEMBLYAI_DEFAULT_MAX_RETRIES = 3
