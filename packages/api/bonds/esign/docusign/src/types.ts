/**
 * Type definitions for the DocuSign e-signature provider: the core
 * `@molecule/api-esign` contract re-exported, plus the subset of the DocuSign
 * eSignature REST API v2.1 and Connect wire shapes this bond reads. Every
 * wire field is optional because the network is not trusted.
 *
 * @module
 */

export type {
  CreateSignatureRequestInput,
  EsignDocument,
  EsignProvider,
  EsignWebhookEvent,
  EsignWebhookEventType,
  SignatureRequest,
  SignatureRequestStatus,
  Signer,
  SignerStatus,
  SignerWithStatus,
} from '@molecule/api-esign'

/**
 * One signer recipient as DocuSign reports it under `recipients.signers[]`.
 */
export interface DocuSignSignerRaw {
  /** Envelope-local recipient id (a numeric string such as `'1'`). */
  recipientId?: string
  /** Signer email address. */
  email?: string
  /** Signer display name. */
  name?: string
  /** Template role name, when the signer fills a template role. */
  roleName?: string
  /** Recipient status: `created`, `sent`, `delivered`, `signed`, `completed`, `declined`, `autoresponded`, … */
  status?: string
  /** When the signer signed (DocuSign timestamps carry up to 7 fractional digits). */
  signedDateTime?: string
  /** When the signer declined. */
  declinedDateTime?: string
  /** Routing order (a numeric string). */
  routingOrder?: string
}

/**
 * The parts of a DocuSign envelope (`GET /envelopes/{envelopeId}?include=recipients`,
 * or a Connect `envelopeSummary`) this bond reads.
 */
export interface DocuSignEnvelopeRaw {
  /** The envelope id — the normalized `SignatureRequest.id`. */
  envelopeId?: string
  /** Envelope status: `created`, `sent`, `delivered`, `signed`, `completed`, `declined`, `voided`, … */
  status?: string
  /** When every recipient finished and the envelope completed. */
  completedDateTime?: string
  /** Why the envelope was voided. DocuSign voids an expired envelope with a reason that mentions expiry. */
  voidedReason?: string
  /** Recipients, present when requested with `include=recipients` (or in a Connect summary). */
  recipients?: {
    /** Signer recipients. */
    signers?: DocuSignSignerRaw[]
  }
}

/**
 * The response of `POST /v2.1/accounts/{accountId}/envelopes`.
 */
export interface DocuSignEnvelopeSummaryRaw {
  /** The new envelope's id. */
  envelopeId?: string
  /** Status after creation (`sent` for envelopes this bond creates). */
  status?: string
  /** When the status was set. */
  statusDateTime?: string
  /** Relative URI of the envelope. */
  uri?: string
}

/**
 * DocuSign's JSON error body. The REST API answers `{ errorCode, message }`;
 * the OAuth token endpoint answers `{ error, error_description }`.
 */
export interface DocuSignErrorBody {
  /** REST API error code, e.g. `ENVELOPE_DOES_NOT_EXIST`, `USER_AUTHENTICATION_FAILED`. */
  errorCode?: string
  /** REST API error message. */
  message?: string
  /** OAuth error code, e.g. `consent_required`, `invalid_grant`. */
  error?: string
  /** OAuth error description. */
  error_description?: string
}

/**
 * The response of the OAuth token endpoint for a JWT Grant.
 */
export interface DocuSignTokenResponse {
  /** The bearer access token. */
  access_token?: string
  /** Always `Bearer`. */
  token_type?: string
  /** Lifetime in seconds (3600 for JWT Grant). */
  expires_in?: number
}

/**
 * A DocuSign Connect webhook delivery in the JSON (SIM) event model.
 */
export interface DocuSignConnectEvent {
  /** Event name, e.g. `envelope-completed`, `recipient-completed`, `envelope-voided`. */
  event?: string
  /** API version the payload follows (`v2.1`). */
  apiVersion?: string
  /** Relative URI of the envelope. */
  uri?: string
  /** Delivery retry count. */
  retryCount?: number
  /** The Connect configuration that produced the delivery. */
  configurationId?: number
  /** When DocuSign generated the event. */
  generatedDateTime?: string
  /** The event data. */
  data?: {
    /** Account id the envelope belongs to. */
    accountId?: string
    /** User id that owns the envelope. */
    userId?: string
    /** The envelope the event refers to. */
    envelopeId?: string
    /** The recipient a `recipient-*` event refers to. */
    recipientId?: string
    /** Envelope summary, present when the Connect configuration includes envelope data. */
    envelopeSummary?: DocuSignEnvelopeRaw
  }
}
