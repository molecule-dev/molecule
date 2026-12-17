/**
 * 1Password Connect endpoint constants.
 *
 * @module
 */

/**
 * Path of the Connect REST API on a Connect server. Connect is self-hosted,
 * so there is no vendor-wide host: the default base URL is
 * `${OP_CONNECT_HOST}/v1`, and `OP_CONNECT_BASE_URL` replaces it entirely
 * (for a Connect server mounted under another path behind a proxy).
 */
export const ONEPASSWORD_CONNECT_API_PATH = '/v1'

/** How long one Connect request (headers and body) may take, in milliseconds. */
export const ONEPASSWORD_CONNECT_TIMEOUT_MS = 10_000
