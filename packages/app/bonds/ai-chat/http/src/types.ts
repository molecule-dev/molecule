/**
 * HTTP/SSE chat provider configuration.
 *
 * @module
 */

/**
 * Configuration for http chat.
 */
export interface HttpChatConfig {
  /** Base URL for API requests. Use an absolute URL on Expo devices. Defaults to '' (same origin) on web. */
  baseUrl?: string
  /** Custom headers to include in requests. */
  headers?: Record<string, string>
}
