/**
 * Type definitions for the Postmark email provider.
 *
 * @module
 */

export type { EmailMessage, EmailSendResult, EmailTransport } from '@molecule/api-emails'

/**
 * One entry of a send request's `Attachments[]`, exactly as the Postmark REST
 * API expects it: base64 `Content` plus PascalCase metadata.
 */
export interface PostmarkAttachment {
  /** File name shown to the recipient. Postmark rejects executable file types (`exe`, `bat`, `msi`, …). */
  Name: string
  /** File content, base64-encoded. */
  Content: string
  /** MIME type of the file. Always sent: Postmark's API documents it on every attachment. */
  ContentType: string
  /** Content-ID for an inline image, in Postmark's `cid:<id>` form — the same string as the HTML body's `<img src="cid:<id>">`. */
  ContentID?: string
}

/**
 * One entry of a send request's `Headers[]`: a custom email header.
 */
export interface PostmarkHeader {
  /** Header name, e.g. `X-Entity-Ref-ID` or `Message-ID`. */
  Name: string
  /** Header value. */
  Value: string
}

/**
 * Request body for `POST /email`. Field names are the REST API's own
 * (PascalCase), and every recipient field is ONE comma-separated string —
 * not an array.
 */
export interface PostmarkSendRequest {
  /** Sender, as a bare address or `Name <address>`. Must be a confirmed Sender Signature or on a verified domain. */
  From: string
  /** Recipients, comma-separated (Postmark accepts at most 50 across `To`, `Cc` and `Bcc` combined). */
  To: string
  /** Subject line. */
  Subject: string
  /** CC recipients, comma-separated. */
  Cc?: string
  /** BCC recipients, comma-separated. */
  Bcc?: string
  /** Reply-To address (several are comma-separated). */
  ReplyTo?: string
  /** HTML body (Postmark requires `HtmlBody` or `TextBody`). */
  HtmlBody?: string
  /** Plain-text body (Postmark requires `HtmlBody` or `TextBody`). */
  TextBody?: string
  /** ID of the message stream to send through. When omitted the client applies `POSTMARK_MESSAGE_STREAM`, and Postmark falls back to `outbound`. */
  MessageStream?: string
  /** Custom email headers. */
  Headers?: PostmarkHeader[]
  /** File attachments. */
  Attachments?: PostmarkAttachment[]
}

/**
 * What {@link PostmarkClient.send} resolves with: the HTTP status of the
 * accepted request and the `MessageID` Postmark returned in the response body.
 */
export interface PostmarkSendResponse {
  /** HTTP status code of the response (2xx). */
  status: number
  /** The `MessageID` from the response body, when present. */
  id?: string
}

/**
 * Postmark's JSON error body (`{ ErrorCode, Message }`), with every field
 * optional because the wire is not trusted.
 */
export interface PostmarkErrorBody {
  /** Postmark's numeric API error code, e.g. `10` (bad token), `300` (invalid request), `406` (inactive recipient). */
  ErrorCode?: number
  /** Human-readable error message. */
  Message?: string
}

/**
 * The narrow HTTP client this bond uses to reach Postmark.
 */
export interface PostmarkClient {
  /**
   * Sends one email via `POST /email`.
   * @returns The HTTP status and the message id.
   */
  send(request: PostmarkSendRequest): Promise<PostmarkSendResponse>
}
