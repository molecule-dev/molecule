/**
 * Types for the Confluence documents bond.
 *
 * @module
 */

import type { ConfluenceApiError } from './client.js'

/** The Confluence configuration resolved from the environment for one call. */
export interface ConfluenceRequestConfig {
  /** The REST API v2 base URL, without a trailing slash (default `https://<CONFLUENCE_DOMAIN>/wiki/api/v2`). */
  baseUrl: string
  /** The REST API v1 base URL that CQL search uses: `baseUrl` with `/api/v2` replaced by `/rest/api`. */
  searchBaseUrl: string
  /** The site's wiki URL that page links fall back to (`https://<CONFLUENCE_DOMAIN>/wiki`). */
  siteUrl: string
  /** The `Authorization` header value: HTTP Basic auth of `CONFLUENCE_EMAIL:CONFLUENCE_API_TOKEN`. */
  authorization: string
  /** The one space the bond may use, when `CONFLUENCE_SPACE_ID` is set. */
  spaceId?: string
}

/** The HTTP methods the bond sends. */
export type ConfluenceMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

/** Which REST API a request goes to: v2 (pages, spaces) or v1 (CQL search). */
export type ConfluenceApi = 'v2' | 'search'

/** What to send with one request. */
export interface ConfluenceSendOptions {
  /** The API the path belongs to (default `'v2'`). */
  api?: ConfluenceApi
  /** Query parameters. */
  query?: URLSearchParams
  /** The JSON body (POST / PUT). */
  body?: Record<string, unknown>
}

/**
 * The outcome of one request, before it is reported: the JSON object
 * Confluence answered with (`{}` for an empty 2xx body, such as a delete's
 * 204), or the error and its telemetry class.
 */
export type ConfluenceSendResult =
  | {
      /** Confluence answered 2xx with a JSON object or an empty body. */
      ok: true
      /** The HTTP status. */
      status: number
      /** The parsed response body (`{}` when it was empty). */
      data: Record<string, unknown>
    }
  | {
      /** Confluence gave no usable answer. */
      ok: false
      /** The error to throw. */
      error: ConfluenceApiError
      /** The failure class reported to telemetry (e.g. `ConfluenceHttp404`, `ConfluenceTimeout`). */
      failure: string
    }

/** A block's storage-format XHTML, the shape of `DocumentBlock.raw` for this bond. */
export interface ConfluenceRawBlock {
  /** One storage-format element, such as `<p>Hi</p>`, `<table>…</table>` or a macro. */
  storage: string
}
