/**
 * Deepgram defaults.
 *
 * @module
 */

import type { DeepgramDiarizeModel } from './types.js'

/**
 * Deepgram's REST API base URL, version path included. Override it with the
 * `DEEPGRAM_BASE_URL` env var or the `baseUrl` config (EU data residency:
 * `https://api.eu.deepgram.com/v1`; self-hosted: your deployment's `/v1` URL).
 */
export const DEEPGRAM_DEFAULT_BASE_URL = 'https://api.deepgram.com/v1'

/** Default speech-to-text model. */
export const DEEPGRAM_DEFAULT_STT_MODEL = 'nova-3'

/** Default text-to-speech voice (Deepgram names voices as models). */
export const DEEPGRAM_DEFAULT_VOICE = 'aura-2-thalia-en'

/** Default diarizer: Deepgram's newest batch diarizer. */
export const DEEPGRAM_DEFAULT_DIARIZE_MODEL: DeepgramDiarizeModel = 'latest'

/** Default number of retries for a 429 / 502 / 503 / 504 response. */
export const DEEPGRAM_DEFAULT_MAX_RETRIES = 2
