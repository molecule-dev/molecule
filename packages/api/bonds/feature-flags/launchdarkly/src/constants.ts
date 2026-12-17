/**
 * LaunchDarkly's default service origins.
 *
 * @module
 */

/**
 * Origin of LaunchDarkly's server-side SDK polling endpoint
 * (`GET /sdk/latest-all`), which flag evaluation reads. Override with
 * `LAUNCHDARKLY_BASE_URL` (a Relay Proxy, or the federal or EU instance).
 */
export const LAUNCHDARKLY_DEFAULT_BASE_URL = 'https://sdk.launchdarkly.com'

/**
 * Origin of LaunchDarkly's REST API (`/api/v2`), which flag management
 * calls. Override with `LAUNCHDARKLY_API_BASE_URL` (the federal or EU
 * instance).
 */
export const LAUNCHDARKLY_DEFAULT_API_BASE_URL = 'https://app.launchdarkly.com'
