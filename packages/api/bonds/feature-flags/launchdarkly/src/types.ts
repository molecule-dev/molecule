/**
 * LaunchDarkly feature flags provider configuration and error types.
 *
 * @module
 */

/**
 * Configuration options for the LaunchDarkly feature flags provider.
 *
 * Every field is optional. A value given here wins over its environment
 * variable; an omitted field is read from the environment on EACH call, so a
 * secret resolved after import is honored.
 */
export interface LaunchDarklyFlagConfig {
  /** Server-side SDK key of one environment. Falls back to `LAUNCHDARKLY_SDK_KEY`. */
  sdkKey?: string

  /** API access token for flag management. Falls back to `LAUNCHDARKLY_API_KEY`. */
  apiKey?: string

  /** Key of the project that holds the flags. Falls back to `LAUNCHDARKLY_PROJECT_KEY`. */
  projectKey?: string

  /** Key of the environment the SDK key belongs to. Falls back to `LAUNCHDARKLY_ENV_KEY`. */
  environmentKey?: string

  /**
   * Origin of the SDK polling endpoint. Falls back to `LAUNCHDARKLY_BASE_URL`.
   *
   * @default 'https://sdk.launchdarkly.com'
   */
  baseUrl?: string

  /**
   * Origin of the REST API. Falls back to `LAUNCHDARKLY_API_BASE_URL`.
   *
   * @default 'https://app.launchdarkly.com'
   */
  apiBaseUrl?: string

  /**
   * How long the fetched flag payload is evaluated from memory before the
   * next check revalidates it with a conditional request (`If-None-Match`),
   * in milliseconds. LaunchDarkly's own SDKs poll no more often than every
   * 30 seconds.
   *
   * @default 30000
   */
  cacheTtlMs?: number

  /**
   * How long one LaunchDarkly request may take before it is aborted, in
   * milliseconds.
   *
   * @default 5000
   */
  requestTimeoutMs?: number
}

/**
 * The error body LaunchDarkly returns with a non-2xx response.
 */
export interface LaunchDarklyErrorBody {
  /** The general class of error, e.g. `not_found`, `invalid_request`, `unauthorized`, `rate_limited`. */
  code?: string

  /** LaunchDarkly's explanation of what went wrong. */
  message?: string

  /** The id of this error, for LaunchDarkly Support. */
  id?: string
}
