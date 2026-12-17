/**
 * Mistral API defaults.
 *
 * @module
 */

/**
 * Mistral's REST API base URL, including the `/v1` version segment. Override it
 * with the `MISTRAL_BASE_URL` environment variable or `config.baseUrl`.
 */
export const MISTRAL_DEFAULT_BASE_URL = 'https://api.mistral.ai/v1'

/**
 * The model a chat call uses when the call, the provider config and the
 * `MISTRAL_MODEL` environment variable all name none.
 */
export const MISTRAL_DEFAULT_MODEL = 'mistral-medium-latest'
