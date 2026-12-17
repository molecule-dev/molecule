/**
 * Type definitions for the Brevo email provider.
 *
 * @module
 */

export type { EmailMessage, EmailSendResult, EmailTransport } from '@molecule/api-emails'

/**
 * One address in a Brevo send request (`sender`, `to[]`, `cc[]`, `bcc[]`,
 * `replyTo`). Brevo takes addresses as objects, never as `Name <address>`
 * strings.
 */
export interface BrevoAddress {
  /** The bare email address. */
  email: string
  /** Optional display name. */
  name?: string
}

/**
 * One entry of a send request's `attachment[]`, exactly as the Brevo REST API
 * expects it. Brevo derives the MIME type from the file extension of `name`
 * (there is no content-type or content-id field).
 */
export interface BrevoAttachment {
  /** File content, base64-encoded. */
  content: string
  /** File name shown to the recipient; its extension must be on Brevo's allow-list. */
  name: string
}

/**
 * Request body for `POST /smtp/email`. Field names are the REST API's own
 * (`sender`, `htmlContent`, `textContent`, `attachment`) — NOT the core
 * message's (`from`, `html`, `text`, `attachments`).
 */
export interface BrevoSendRequest {
  /** Sender — a verified sender or an address on a domain authenticated in Brevo. */
  sender: BrevoAddress
  /** Recipients. */
  to: BrevoAddress[]
  /** Subject line. */
  subject: string
  /** CC recipients. */
  cc?: BrevoAddress[]
  /** BCC recipients. */
  bcc?: BrevoAddress[]
  /** Reply-To address. */
  replyTo?: BrevoAddress
  /** HTML body (Brevo requires `htmlContent` or `textContent`). */
  htmlContent?: string
  /** Plain-text body (Brevo requires `htmlContent` or `textContent`). */
  textContent?: string
  /** File attachments. */
  attachment?: BrevoAttachment[]
}

/**
 * What {@link BrevoClient.send} resolves with: the HTTP status of the accepted
 * request and the `messageId` Brevo returned in the response body.
 */
export interface BrevoSendResponse {
  /** HTTP status code of the response (2xx; Brevo answers `201 Created`). */
  status: number
  /** The `messageId` from the response body, when present. */
  id?: string
}

/**
 * Brevo's JSON error body (`{ code, message }`), with every field optional
 * because the wire is not trusted.
 */
export interface BrevoErrorBody {
  /** Machine-readable error code, e.g. `invalid_parameter`, `unauthorized`, `not_enough_credits`, `permission_denied`. */
  code?: string
  /** Human-readable error message. */
  message?: string
}

/**
 * The narrow HTTP client this bond uses to reach Brevo.
 */
export interface BrevoClient {
  /**
   * Sends one email via `POST /smtp/email`.
   * @param request - The Brevo request body.
   * @returns The HTTP status and the message id.
   */
  send(request: BrevoSendRequest): Promise<BrevoSendResponse>
}
