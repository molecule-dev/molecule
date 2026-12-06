/**
 * Configuration for the Readability web content provider.
 *
 * @module
 */

/** Options for `createProvider()`. */
export interface ReadabilityWebContentConfig {
  /**
   * Per-fetch timeout in milliseconds (`fetch` only; `extract` never touches
   * the network). Defaults to `30_000`.
   */
  timeoutMs?: number

  /**
   * Largest response body a fetch reads, in bytes. Defaults to 3 MB — a
   * bigger body is refused rather than read into memory. `extract` is bounded
   * by the caller's own HTML size instead.
   */
  maxFetchBytes?: number

  /**
   * The `User-Agent` sent on fetches. Defaults to
   * `molecule-web-content/1.0 (+https://www.molecule.dev)` — an honest
   * product string, not a browser disguise.
   */
  userAgent?: string

  /**
   * Let a `url:` fetch reach private, loopback and link-local addresses. Off
   * by default: a URL, and every redirect it follows, is read only when the
   * target resolves to public addresses. Turn it on to read pages inside your
   * own network (an intranet page, a service on this host), and only for URLs
   * you trust: a person's URL could then read anything this process can.
   */
  allowPrivateNetworks?: boolean
}
