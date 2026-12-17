/**
 * Onfido (Entrust) bond types.
 *
 * Re-exports the normalized contract from `@molecule/api-kyc`, declares the
 * options accepted by {@link createProvider}, and describes the subset of
 * Onfido API v3.6 wire objects the bond reads.
 *
 * @module
 */

import type { CreateKycSessionOptions, KycVerificationType } from '@molecule/api-kyc'

export type {
  CreateKycSessionOptions,
  KycProvider,
  KycSession,
  KycSessionStatus,
  KycStatus,
  KycVerificationType,
  KycWebhookEvent,
  KycWebhookEventType,
  KycWebhookHeaders,
} from '@molecule/api-kyc'

/**
 * Onfido data-residency region. Each region is a separate API host, and an
 * API token only works in the region its account lives in.
 */
export type OnfidoRegion = 'eu' | 'us' | 'ca'

/**
 * Which Onfido object backs a molecule session id: an Onfido Studio
 * workflow run, or a classic check.
 */
export type OnfidoSessionKind = 'workflow_run' | 'check'

/**
 * A molecule session id split into the Onfido object kind and the raw Onfido
 * id (the id the Onfido dashboard shows).
 */
export interface OnfidoSessionRef {
  /** The Onfido object behind the session. */
  kind: OnfidoSessionKind
  /** The raw Onfido id of that object. */
  id: string
}

/**
 * Applicant details sent to `POST /applicants` when a session is created.
 * Every field is optional: an Onfido Studio workflow can collect the data
 * itself. Supply real values only — Onfido compares them with the document,
 * so a placeholder name makes the check fail.
 */
export interface OnfidoApplicantDetails {
  /** The applicant's first name. */
  firstName?: string
  /** The applicant's last name. */
  lastName?: string
  /** The applicant's email address. */
  email?: string
  /** Date of birth as `YYYY-MM-DD`. */
  dob?: string
  /** Phone number in E.164 format. */
  phoneNumber?: string
  /** ISO 3166-1 alpha-3 country of residence (sent as `location.country_of_residence`). */
  countryOfResidence?: string
}

/**
 * Builds the applicant details for a session from the caller's create
 * options (for example by looking the user up in your database).
 *
 * @param options - The options passed to `createVerificationSession`.
 * @returns The applicant details to send to Onfido.
 */
export type OnfidoApplicantDetailsResolver = (
  options: CreateKycSessionOptions,
) => OnfidoApplicantDetails | Promise<OnfidoApplicantDetails>

/**
 * Configuration options for {@link createProvider}.
 *
 * Every field falls back to an environment variable read on each call (never
 * at import time), so `createProvider()` with no arguments works once the
 * secrets are resolved.
 */
export interface OnfidoProviderOptions {
  /** Onfido API token. Defaults to `process.env.ONFIDO_API_TOKEN`. */
  apiToken?: string
  /** Onfido webhook token. Defaults to `process.env.ONFIDO_WEBHOOK_TOKEN`. */
  webhookToken?: string
  /**
   * Onfido Studio workflow id. Defaults to `process.env.ONFIDO_WORKFLOW_ID`.
   * When set, sessions are workflow runs with a hosted link; when unset they
   * are classic checks.
   */
  workflowId?: string
  /** Account region. Defaults to `process.env.ONFIDO_REGION`, then `eu`. */
  region?: OnfidoRegion
  /**
   * Full API base URL including the version path (e.g.
   * `https://api.eu.onfido.com/v3.6`). Defaults to
   * `process.env.ONFIDO_BASE_URL`, then the region's URL.
   */
  baseUrl?: string
  /** Request timeout in milliseconds. Defaults to `15_000`. */
  timeoutMs?: number
  /** Supplies applicant details for `POST /applicants`. Defaults to sending none. */
  applicantDetails?: OnfidoApplicantDetailsResolver
  /**
   * Report names requested per verification type on the classic check path
   * (ignored when a workflow id is set). Missing types use
   * {@link ONFIDO_DEFAULT_REPORT_NAMES}.
   */
  checkReportNames?: Partial<Record<KycVerificationType, string[]>>
}

/**
 * The JSON error body Onfido returns on a non-2xx response
 * (`{ "error": { "type", "message", "fields" } }`), narrowed to its known fields.
 */
export interface OnfidoErrorBody {
  /** Machine-readable error type, e.g. `validation_error` or `authorization_error`. */
  type?: string
  /** Human-readable error message. */
  message?: string
  /** Per-field validation errors, when Onfido sent them. */
  fields?: Record<string, unknown>
}
