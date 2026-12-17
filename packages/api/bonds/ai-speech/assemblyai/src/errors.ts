/**
 * The error a failed AssemblyAI call throws.
 *
 * @module
 */

import type { AssemblyAIErrorBody } from './types.js'

/**
 * Codes this package assigns to failures that are not a plain HTTP error.
 *
 * - `INVALID_RESPONSE` — a 2xx response did not carry the JSON AssemblyAI documents.
 * - `TRANSCRIPT_ERROR` — the transcript job finished with `status: 'error'`.
 * - `TRANSLATION_FAILED` — the job completed without the requested English translation.
 * - `TIMEOUT` — the call ran past `config.timeoutMs`.
 */
export type AssemblyAIErrorCode =
  'INVALID_RESPONSE' | 'TRANSCRIPT_ERROR' | 'TRANSLATION_FAILED' | 'TIMEOUT'

/**
 * An AssemblyAI call that failed at the vendor boundary.
 *
 * - `status` is the HTTP status of the response that reported the failure, or
 *   `0` when no response arrived (DNS, connection refused, TLS — the original
 *   error is `cause`) or the call ran out of time (`code: 'TIMEOUT'`).
 * - `code` is one of {@link AssemblyAIErrorCode}, the low-level network code
 *   (e.g. `ECONNREFUSED`) when `status` is `0`, or `undefined` for a plain HTTP
 *   error (AssemblyAI's error bodies carry a message only).
 * - `body` is the parsed error body when AssemblyAI sent JSON.
 * - `transcriptId` is the AssemblyAI transcript id once one was created.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: AssemblyAI's status
 * describes OUR request to AssemblyAI (a 401 is a bad key), not the caller's
 * request to the app, so API middleware answers its generic 500 instead of
 * echoing it.
 */
export class AssemblyAIApiError extends Error {
  /** HTTP status of the failing response, or `0` when none arrived / the call timed out. */
  readonly status: number
  /** This package's failure code, the network error code, or `undefined` for a plain HTTP error. */
  readonly code: string | undefined
  /** The parsed error body, when AssemblyAI answered with JSON. */
  readonly body: AssemblyAIErrorBody | undefined
  /** The AssemblyAI transcript id, once the transcript was created. */
  readonly transcriptId: string | undefined

  /**
   * Builds the error.
   *
   * @param init - The failure details.
   * @param init.status - HTTP status, or `0` when no response arrived or the call timed out.
   * @param init.message - Human-readable message.
   * @param init.code - Machine-readable code, when known.
   * @param init.body - The parsed error body, when AssemblyAI sent JSON.
   * @param init.transcriptId - The transcript id, when one was created.
   * @param init.cause - The underlying error (network failures).
   */
  constructor(init: {
    status: number
    message: string
    code?: string
    body?: AssemblyAIErrorBody
    transcriptId?: string
    cause?: unknown
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'AssemblyAIApiError'
    this.status = init.status
    this.code = init.code
    this.body = init.body
    this.transcriptId = init.transcriptId
  }
}
