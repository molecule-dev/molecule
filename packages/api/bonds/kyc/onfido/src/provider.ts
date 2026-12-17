/**
 * Onfido (Entrust) KYC provider.
 *
 * Implements the {@link KycProvider} contract against the Onfido REST API
 * v3.6 with global `fetch` and manual `X-SHA2-Signature` verification — no
 * Onfido SDK. A session is an Onfido Studio workflow run (when a workflow id
 * is configured) or a classic check, each created for a fresh applicant.
 *
 * Tokens (`ONFIDO_API_TOKEN`, `ONFIDO_WEBHOOK_TOKEN`) and Onfido's free-text
 * error details never appear in thrown messages or telemetry.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  CreateKycSessionOptions,
  KycProvider,
  KycSession,
  KycSessionStatus,
  KycVerificationType,
  KycWebhookEvent,
  KycWebhookHeaders,
} from '@molecule/api-kyc'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  invalidResponse,
  isRecord,
  onfidoRequest,
  type OnfidoRequestConfig,
  trackWebhookFailure,
} from './client.js'
import {
  ONFIDO_DEFAULT_REPORT_NAMES,
  ONFIDO_DEFAULT_TIMEOUT_MS,
  resolveOnfidoBaseUrl,
} from './config.js'
import {
  OnfidoCancelUnsupportedError,
  OnfidoWebhookError,
  type OnfidoWebhookFailure,
} from './errors.js'
import {
  buildTags,
  decodeTags,
  normalizeCheck,
  normalizeWorkflowRun,
  readString,
  toEpochMillis,
  toVerificationType,
  toWebhookEventType,
  USER_ID_TAG,
  VERIFICATION_TYPE_TAG,
} from './mapping.js'
import { formatOnfidoSessionId, parseOnfidoSessionId } from './session-id.js'
import { ONFIDO_SIGNATURE_HEADER, verifyOnfidoSignature } from './signature.js'
import type {
  OnfidoApplicantDetails,
  OnfidoProviderOptions,
  OnfidoSessionKind,
  OnfidoSessionRef,
} from './types.js'

/** Telemetry names for refused webhooks (`unsupported_event` is normal traffic, never reported). */
const WEBHOOK_FAILURE_NAMES: Record<Exclude<OnfidoWebhookFailure, 'unsupported_event'>, string> = {
  signature_missing: 'OnfidoWebhookSignatureMissing',
  signature_malformed: 'OnfidoWebhookSignatureMalformed',
  signature_mismatch: 'OnfidoWebhookSignatureMismatch',
  invalid_payload: 'OnfidoWebhookInvalidPayload',
}

/**
 * Reads the first header value (case-insensitively) from a header bag whose
 * values may be `string | string[] | undefined`.
 *
 * @param headers - Inbound webhook headers.
 * @param name - Header name to look up.
 * @returns The header value, or undefined.
 */
const headerValue = (headers: KycWebhookHeaders, name: string): string | undefined => {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue
    if (Array.isArray(value)) return value[0]
    if (typeof value === 'string') return value
  }
  return undefined
}

/**
 * Reports a refused webhook to telemetry (except `unsupported_event`) and
 * returns the error to throw.
 *
 * @param error - The refusal.
 * @returns The same error.
 */
const refuse = (error: OnfidoWebhookError): OnfidoWebhookError => {
  if (error.reason !== 'unsupported_event') trackWebhookFailure(WEBHOOK_FAILURE_NAMES[error.reason])
  return error
}

/**
 * Builds the `POST /applicants` body from applicant details, omitting
 * fields that were not supplied.
 *
 * @param details - The applicant details.
 * @returns The request body.
 */
const toApplicantBody = (details: OnfidoApplicantDetails): Record<string, unknown> => {
  const body: Record<string, unknown> = {}
  if (details.firstName) body.first_name = details.firstName
  if (details.lastName) body.last_name = details.lastName
  if (details.email) body.email = details.email
  if (details.dob) body.dob = details.dob
  if (details.phoneNumber) body.phone_number = details.phoneNumber
  if (details.countryOfResidence) {
    body.location = { country_of_residence: details.countryOfResidence }
  }
  return body
}

/**
 * Builds the API path of the Onfido object behind a session.
 *
 * @param ref - The parsed session id.
 * @returns The URL-encoded API path.
 */
const objectPath = (ref: OnfidoSessionRef): string =>
  `${ref.kind === 'workflow_run' ? '/workflow_runs' : '/checks'}/${encodeURIComponent(ref.id)}`

/**
 * Translates an Onfido workflow run or check into the normalized
 * {@link KycSessionStatus}.
 *
 * @param kind - Which Onfido object `source` is.
 * @param source - The workflow run or check JSON.
 * @param operation - Bond operation label, for the invalid-response error.
 * @returns The normalized status.
 */
const toStatus = (
  kind: OnfidoSessionKind,
  source: Record<string, unknown>,
  operation: string,
): KycSessionStatus => {
  const id = readString(source, 'id')
  if (!id) throw invalidResponse(operation)
  const outcome = kind === 'workflow_run' ? normalizeWorkflowRun(source) : normalizeCheck(source)
  return {
    sessionId: formatOnfidoSessionId(kind, id),
    status: outcome.status,
    type: toVerificationType(decodeTags(source.tags)?.[VERIFICATION_TYPE_TAG]),
    lastErrorCode: outcome.lastErrorCode,
    lastErrorReason: outcome.lastErrorReason,
  }
}

/**
 * Creates an Onfido KYC provider.
 *
 * Nothing is read up front: the API token, webhook token, workflow id,
 * region and base URL come from `options` or the environment on every call.
 * With a workflow id, sessions are Onfido Studio workflow runs whose hosted
 * `link.url` is the session `url`; without one, they are classic checks
 * whose `url` is Onfido's applicant form (`form_uri`) or `null`.
 *
 * @param options - Optional overrides; each falls back to its `ONFIDO_*` env var.
 * @returns A {@link KycProvider} implementation.
 */
export const createProvider = (options: OnfidoProviderOptions = {}): KycProvider => {
  const timeoutMs = options.timeoutMs ?? ONFIDO_DEFAULT_TIMEOUT_MS

  const requestConfig = (): OnfidoRequestConfig => {
    const apiToken = options.apiToken || process.env.ONFIDO_API_TOKEN
    if (!apiToken) {
      // Tagged config-missing error → clean 503 + 'config.notConfigured'
      // instead of an opaque Onfido 401 from an unauthenticated request.
      throw configNotConfiguredError('ONFIDO_API_TOKEN', 'identity verification')
    }
    return {
      apiToken,
      baseUrl: resolveOnfidoBaseUrl({ baseUrl: options.baseUrl, region: options.region }),
      timeoutMs,
    }
  }

  const webhookToken = (): string => {
    const token = options.webhookToken || process.env.ONFIDO_WEBHOOK_TOKEN
    if (!token) {
      throw configNotConfiguredError('ONFIDO_WEBHOOK_TOKEN', 'identity verification webhooks')
    }
    return token
  }

  const workflowId = (): string | undefined =>
    options.workflowId || process.env.ONFIDO_WORKFLOW_ID || undefined

  const reportNames = (type: KycVerificationType): string[] => [
    ...(options.checkReportNames?.[type] ?? ONFIDO_DEFAULT_REPORT_NAMES[type]),
  ]

  const fetchStatus = async (
    operation: string,
    ref: OnfidoSessionRef,
  ): Promise<KycSessionStatus> => {
    const source = await onfidoRequest(operation, 'GET', objectPath(ref), requestConfig())
    return toStatus(ref.kind, source, operation)
  }

  return {
    async createVerificationSession(createOptions: CreateKycSessionOptions): Promise<KycSession> {
      const tags = buildTags(createOptions)
      const config = requestConfig()
      const details = options.applicantDetails ? await options.applicantDetails(createOptions) : {}

      const applicant = await onfidoRequest(
        'createApplicant',
        'POST',
        '/applicants',
        config,
        toApplicantBody(details),
      )
      const applicantId = readString(applicant, 'id')
      if (!applicantId) throw invalidResponse('createApplicant')

      const flow = workflowId()
      if (flow) {
        const body: Record<string, unknown> = {
          workflow_id: flow,
          applicant_id: applicantId,
          customer_user_id: createOptions.userId,
          tags,
        }
        if (createOptions.returnUrl) {
          body.link = {
            completed_redirect_url: createOptions.returnUrl,
            expired_redirect_url: createOptions.returnUrl,
          }
        }
        const run = await onfidoRequest('createWorkflowRun', 'POST', '/workflow_runs', config, body)
        const runId = readString(run, 'id')
        if (!runId) throw invalidResponse('createWorkflowRun')
        const link = isRecord(run.link) ? run.link : {}
        return {
          sessionId: formatOnfidoSessionId('workflow_run', runId),
          url: readString(link, 'url') ?? null,
          expiresAt: toEpochMillis(link.expires_at),
        }
      }

      const body: Record<string, unknown> = {
        applicant_id: applicantId,
        report_names: reportNames(createOptions.type),
        applicant_provides_data: true,
        // The caller redirects the user to the form; Onfido must not email it.
        suppress_form_emails: true,
        tags,
      }
      if (createOptions.returnUrl) body.redirect_uri = createOptions.returnUrl
      const check = await onfidoRequest('createCheck', 'POST', '/checks', config, body)
      const checkId = readString(check, 'id')
      if (!checkId) throw invalidResponse('createCheck')
      return {
        sessionId: formatOnfidoSessionId('check', checkId),
        url: readString(check, 'form_uri') ?? null,
      }
    },

    async getVerificationStatus(sessionId: string): Promise<KycSessionStatus> {
      return fetchStatus('getStatus', parseOnfidoSessionId(sessionId))
    },

    async cancelVerificationSession(sessionId: string): Promise<KycSessionStatus> {
      // Onfido has no cancel endpoint for workflow runs or checks. A session
      // that already ended without a decision (abandoned run, withdrawn
      // check) is returned as-is, which keeps cancel idempotent; any other
      // state is refused rather than pretending it was canceled.
      const current = await fetchStatus('cancelSession', parseOnfidoSessionId(sessionId))
      if (current.status === 'canceled') return current
      throw new OnfidoCancelUnsupportedError(sessionId, current.status)
    },

    async processWebhook(
      headers: KycWebhookHeaders,
      body: string | Buffer,
    ): Promise<KycWebhookEvent> {
      const token = webhookToken()
      try {
        verifyOnfidoSignature(body, headerValue(headers, ONFIDO_SIGNATURE_HEADER), token)
      } catch (error) {
        if (error instanceof OnfidoWebhookError) throw refuse(error)
        throw error
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(typeof body === 'string' ? body : body.toString('utf8'))
      } catch (error) {
        // The SyntaxError only describes the parse position, never the body.
        throw refuse(
          new OnfidoWebhookError(
            'invalid_payload',
            'Onfido webhook payload is not valid JSON',
            error,
          ),
        )
      }
      const payload = isRecord(parsed) ? parsed.payload : undefined
      const action = readString(payload, 'action')
      const objectId = isRecord(payload) ? readString(payload.object, 'id') : undefined
      if (!isRecord(parsed) || !isRecord(payload) || !action || !objectId) {
        throw refuse(
          new OnfidoWebhookError(
            'invalid_payload',
            'Onfido webhook payload is missing payload.action or payload.object.id',
          ),
        )
      }

      let kind: OnfidoSessionKind
      let source: Record<string, unknown>
      if (action === 'workflow_run.completed') {
        kind = 'workflow_run'
        // API v3.6 embeds the full run as payload.resource (covered by the
        // signature); older webhook versions do not, so fetch it then.
        source =
          isRecord(payload.resource) && readString(payload.resource, 'id') === objectId
            ? payload.resource
            : await onfidoRequest(
                'processWebhook',
                'GET',
                objectPath({ kind, id: objectId }),
                requestConfig(),
              )
      } else if (action === 'check.completed' || action === 'check.withdrawn') {
        kind = 'check'
        // Check webhooks carry no result (clear/consider) or tags: fetch the check.
        source = await onfidoRequest(
          'processWebhook',
          'GET',
          objectPath({ kind, id: objectId }),
          requestConfig(),
        )
      } else {
        throw refuse(
          new OnfidoWebhookError(
            'unsupported_event',
            `Onfido webhook event not supported: ${action}`,
          ),
        )
      }

      const status = toStatus(kind, source, 'processWebhook')
      const type = toWebhookEventType(status.status)
      if (!type) {
        throw refuse(
          new OnfidoWebhookError(
            'unsupported_event',
            `Onfido webhook ${action} carries no decision (status: ${status.status})`,
          ),
        )
      }
      const metadata = decodeTags(source.tags)
      return {
        type,
        sessionId: status.sessionId,
        userId: readString(source, 'customer_user_id') ?? metadata?.[USER_ID_TAG],
        verificationType: status.type,
        metadata,
        lastErrorCode: status.lastErrorCode,
        lastErrorReason: status.lastErrorReason,
        raw: { ...parsed },
      }
    },
  }
}

/**
 * The default Onfido provider, configured from `ONFIDO_*` environment
 * variables read on each call (never at import time). Bond it at startup
 * with `setProvider(provider)` from `@molecule/api-kyc`.
 */
export const provider: KycProvider = createProvider()
