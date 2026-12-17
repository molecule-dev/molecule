/**
 * Types for the Notion documents bond.
 *
 * @module
 */

import type { NotionApiError } from './client.js'

/** The Notion configuration resolved from the environment for one request. */
export interface NotionRequestConfig {
  /** The API base URL, without a trailing slash (default `https://api.notion.com/v1`). */
  baseUrl: string
  /** The integration secret or OAuth access token. */
  apiKey: string
}

/** The HTTP methods the bond sends. */
export type NotionMethod = 'GET' | 'POST' | 'PATCH'

/** What to send with one request. */
export interface NotionSendOptions {
  /** Query parameters (GET paging). */
  query?: URLSearchParams
  /** The JSON body (POST / PATCH). */
  body?: Record<string, unknown>
}

/**
 * The outcome of one request, before it is reported: the JSON object Notion
 * answered with, or the error and its telemetry class.
 */
export type NotionSendResult =
  | {
      /** Notion answered 2xx with a JSON object. */
      ok: true
      /** The HTTP status. */
      status: number
      /** The parsed response body. */
      data: Record<string, unknown>
    }
  | {
      /** Notion gave no usable answer. */
      ok: false
      /** The error to throw. */
      error: NotionApiError
      /** The failure class reported to telemetry (e.g. `NotionHttp404`, `NotionTimeout`). */
      failure: string
    }
