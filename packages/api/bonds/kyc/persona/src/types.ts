/**
 * Persona bond types.
 *
 * Declares the options accepted by {@link createProvider}, the Persona
 * provider shape (the `@molecule/api-kyc` contract plus
 * `resumeVerificationSession`), and the parsed error body carried by
 * {@link PersonaApiError}.
 *
 * @module
 */

import type { KycProvider, KycSession, KycVerificationType } from '@molecule/api-kyc'

/**
 * Configuration options for {@link createProvider}.
 *
 * Every field is optional: credentials fall back to environment variables
 * that are read on each call (never at import time), so a secrets bond that
 * resolves `PERSONA_*` into `process.env` after startup is honored.
 */
export interface PersonaProviderOptions {
  /** Persona API key. Defaults to `process.env.PERSONA_API_KEY` on each call. */
  apiKey?: string
  /**
   * Default inquiry template ID (`itmpl_…`, legacy `tmpl_…`, or a pinned
   * version `itmplv_…`). Defaults to `process.env.PERSONA_TEMPLATE_ID`.
   */
  templateId?: string
  /**
   * Per-verification-type template IDs. The Persona template — not the
   * requested `type` — decides which checks run, so map each type you offer
   * to the template that performs it. Types without an entry use
   * {@link PersonaProviderOptions.templateId}.
   */
  templateIds?: Partial<Record<KycVerificationType, string>>
  /** Webhook secret (`wbhsec_…`). Defaults to `process.env.PERSONA_WEBHOOK_SECRET`. */
  webhookSecret?: string
  /**
   * API base URL. Defaults to `process.env.PERSONA_BASE_URL`, then
   * {@link PERSONA_DEFAULT_BASE_URL}. Must be `https://` (plain `http://` is
   * accepted only for localhost) because the API key travels in a header.
   */
  baseUrl?: string
  /**
   * Hosted-flow page the returned `session.url` points at. Defaults to
   * {@link PERSONA_DEFAULT_HOSTED_FLOW_URL}; set it for a custom Persona
   * subdomain.
   */
  hostedFlowUrl?: string
  /** `Persona-Version` header value. Defaults to {@link PERSONA_API_VERSION}. */
  apiVersion?: string
  /** Request timeout in milliseconds. Defaults to `15_000`. */
  timeoutMs?: number
  /**
   * Maximum accepted age of a webhook signature timestamp, in seconds.
   * Defaults to `300`.
   */
  webhookToleranceSeconds?: number
  /**
   * When `true`, only Persona's `approved` decision counts as `verified`:
   * `completed` maps to `processing` and the `inquiry.completed` webhook is
   * rejected as unsupported. Turn this on when you decide inquiries with
   * Persona Workflows or manual review. Defaults to `false`, where
   * `completed` (every required check passed) is `verified`.
   */
  requireApproval?: boolean
}

/**
 * The Persona provider: the full `@molecule/api-kyc` {@link KycProvider}
 * contract plus {@link PersonaKycProvider.resumeVerificationSession}.
 */
export interface PersonaKycProvider extends KycProvider {
  /**
   * Issues a fresh hosted-flow link for an existing inquiry
   * (`POST /inquiries/{id}/resume`). Use it when a returning user must pick
   * up a `pending` inquiry — Persona refuses the plain link once the user has
   * submitted a step — or to reopen an expired one (resuming moves it back to
   * `pending`). The returned `url` carries a session token: give it only to
   * the user who owns the inquiry and never log or store it.
   *
   * @param sessionId - Inquiry ID from {@link KycSession.sessionId}.
   * @returns The session with a token-bearing hosted-flow URL.
   */
  resumeVerificationSession(sessionId: string): Promise<KycSession>
}

/** One entry of a Persona JSON:API error response. */
export interface PersonaErrorItem {
  /** Short error title (e.g. `"Bad Request"`). */
  title?: string
  /** Longer human-readable detail. */
  details?: string
}

/** A Persona error response body: `{ "errors": [{ "title", "details" }] }`. */
export interface PersonaErrorBody {
  /** The errors Persona reported. */
  errors: PersonaErrorItem[]
}
