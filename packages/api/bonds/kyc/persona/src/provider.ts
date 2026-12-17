/**
 * Persona KYC provider.
 *
 * Implements the `@molecule/api-kyc` {@link KycProvider} contract against
 * Persona's Inquiries REST API (`/inquiries`) with global `fetch` and manual
 * `Persona-Signature` verification — no Persona SDK. Credentials are read on
 * every call, never at import time.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type {
  CreateKycSessionOptions,
  KycSession,
  KycSessionStatus,
  KycWebhookEvent,
  KycWebhookHeaders,
} from '@molecule/api-kyc'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { invalidResponse, isRecord, personaRequest, type PersonaRequestConfig } from './client.js'
import { PersonaWebhookError } from './errors.js'
import {
  decodeNote,
  encodeNote,
  failureDetails,
  mapWebhookEvent,
  readInquiry,
  readRecord,
  readString,
  toSession,
  toStatus,
} from './mapping.js'
import {
  PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  PERSONA_SIGNATURE_HEADER,
  verifyPersonaSignature,
} from './signature.js'
import type { PersonaKycProvider, PersonaProviderOptions } from './types.js'

/** Persona's REST API base URL. Override with `PERSONA_BASE_URL`. */
export const PERSONA_DEFAULT_BASE_URL = 'https://withpersona.com/api/v1'

/** Persona's hosted-flow page; `session.url` points here with `?inquiry-id=…`. */
export const PERSONA_DEFAULT_HOSTED_FLOW_URL = 'https://inquiry.withpersona.com/verify'

/** The `Persona-Version` this bond is written against. */
export const PERSONA_API_VERSION = '2023-01-05'

const DEFAULT_TIMEOUT_MS = 15_000

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validates the API base URL and strips trailing slashes. The API key is a
 * Bearer header, so plain `http://` is refused except on loopback.
 *
 * @param raw - The configured base URL.
 * @returns The base URL without a trailing slash.
 * @throws {TypeError} When the URL is unparsable or not https (outside localhost).
 */
const normalizeBaseUrl = (raw: string): string => {
  let url: URL
  try {
    url = new URL(raw)
  } catch (_error) {
    throw new TypeError('PERSONA_BASE_URL is not a valid URL', { cause: _error })
  }
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
  if (!secure) {
    throw new TypeError(
      'PERSONA_BASE_URL must use https:// (http:// is allowed only for localhost) — the API key is sent with every request',
    )
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Reads the first value of a header (case-insensitively) from a header bag
 * whose values may be `string | string[] | undefined`. Array values (a header
 * sent twice) are joined with a space, matching how Persona separates
 * signature sets.
 *
 * @param headers - Inbound webhook headers.
 * @param name - Lower-case header name.
 * @returns The header value, or `undefined`.
 */
const headerValue = (headers: KycWebhookHeaders, name: string): string | undefined => {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    if (Array.isArray(value)) return value.join(' ')
    if (typeof value === 'string') return value
  }
  return undefined
}

/**
 * Rejects an empty inquiry id before any request is made.
 *
 * @param sessionId - The inquiry id.
 * @returns The URL-encoded inquiry id.
 * @throws {TypeError} When the id is empty.
 */
const encodeSessionId = (sessionId: string): string => {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new TypeError('Persona sessionId (inquiry id) is required')
  }
  return encodeURIComponent(sessionId)
}

/**
 * Chooses the create-inquiry attribute for a template ID by its prefix:
 * `tmpl_` (legacy) → `template-id`, `itmplv_` → `inquiry-template-version-id`,
 * anything else → `inquiry-template-id`.
 *
 * @param templateId - The template ID.
 * @returns The attribute name Persona expects.
 */
const templateAttribute = (templateId: string): string => {
  if (templateId.startsWith('tmpl_')) return 'template-id'
  if (templateId.startsWith('itmplv_')) return 'inquiry-template-version-id'
  return 'inquiry-template-id'
}

/**
 * Creates a Persona KYC provider.
 *
 * Nothing is read at creation time: the API key, template ID, webhook secret
 * and base URL come from `options` or `process.env` on every call.
 *
 * @param options - Optional overrides; see {@link PersonaProviderOptions}.
 * @returns A {@link PersonaKycProvider}.
 */
export const createProvider = (options: PersonaProviderOptions = {}): PersonaKycProvider => {
  const hostedFlowUrl = options.hostedFlowUrl ?? PERSONA_DEFAULT_HOSTED_FLOW_URL
  const apiVersion = options.apiVersion ?? PERSONA_API_VERSION
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const toleranceSeconds =
    options.webhookToleranceSeconds ?? PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS
  const requireApproval = options.requireApproval ?? false

  const requestConfig = (): PersonaRequestConfig => {
    const apiKey = options.apiKey ?? process.env.PERSONA_API_KEY
    if (!apiKey) throw configNotConfiguredError('PERSONA_API_KEY', 'identity verification')
    const baseUrl = normalizeBaseUrl(
      options.baseUrl ?? (process.env.PERSONA_BASE_URL || PERSONA_DEFAULT_BASE_URL),
    )
    return { apiKey, baseUrl, apiVersion, timeoutMs }
  }

  const resolveTemplateId = (createOptions: CreateKycSessionOptions): string => {
    const templateId =
      options.templateIds?.[createOptions.type] ??
      options.templateId ??
      process.env.PERSONA_TEMPLATE_ID
    if (!templateId) {
      throw configNotConfiguredError('PERSONA_TEMPLATE_ID', 'identity verification')
    }
    return templateId
  }

  const webhookSecret = (): string => {
    const secret = options.webhookSecret ?? process.env.PERSONA_WEBHOOK_SECRET
    if (!secret) {
      throw configNotConfiguredError('PERSONA_WEBHOOK_SECRET', 'identity verification webhooks')
    }
    return secret
  }

  const fetchStatus = async (
    operation: string,
    encodedId: string,
    config: PersonaRequestConfig,
  ): Promise<KycSessionStatus> => {
    const document = await personaRequest(operation, 'GET', `/inquiries/${encodedId}`, config)
    const inquiry = readInquiry(document)
    if (!inquiry) throw invalidResponse(operation)
    return toStatus(inquiry, requireApproval)
  }

  return {
    async createVerificationSession(createOptions: CreateKycSessionOptions): Promise<KycSession> {
      if (!createOptions.userId)
        throw new TypeError('Persona createVerificationSession needs a userId')
      const config = requestConfig()
      const templateId = resolveTemplateId(createOptions)
      const attributes: Record<string, string> = {
        [templateAttribute(templateId)]: templateId,
        note: encodeNote(createOptions),
      }
      if (createOptions.returnUrl) attributes['redirect-uri'] = createOptions.returnUrl
      const document = await personaRequest('createSession', 'POST', '/inquiries', config, {
        data: { attributes },
        // Links the inquiry to a Persona Account keyed by the caller's user id
        // (the replacement for the deprecated `reference-id` attribute).
        meta: { 'auto-create-account-reference-id': createOptions.userId },
      })
      const inquiry = readInquiry(document)
      if (!inquiry) throw invalidResponse('createSession')
      return toSession(inquiry, hostedFlowUrl, readString(inquiry.meta, 'session-token'))
    },

    async getVerificationStatus(sessionId: string): Promise<KycSessionStatus> {
      const encodedId = encodeSessionId(sessionId)
      return fetchStatus('getStatus', encodedId, requestConfig())
    },

    async cancelVerificationSession(sessionId: string): Promise<KycSessionStatus> {
      const encodedId = encodeSessionId(sessionId)
      const config = requestConfig()
      // Idempotent: an inquiry that already ended (expired or declined) is
      // returned as-is instead of being expired again.
      const current = await fetchStatus('cancelSession', encodedId, config)
      if (current.status === 'canceled') return current
      const document = await personaRequest(
        'cancelSession',
        'POST',
        `/inquiries/${encodedId}/expire`,
        config,
      )
      const inquiry = readInquiry(document)
      if (!inquiry) throw invalidResponse('cancelSession')
      return toStatus(inquiry, requireApproval)
    },

    async resumeVerificationSession(sessionId: string): Promise<KycSession> {
      const encodedId = encodeSessionId(sessionId)
      const document = await personaRequest(
        'resumeSession',
        'POST',
        `/inquiries/${encodedId}/resume`,
        requestConfig(),
      )
      const inquiry = readInquiry(document)
      const sessionToken = inquiry ? readString(inquiry.meta, 'session-token') : undefined
      if (!inquiry || !sessionToken) throw invalidResponse('resumeSession')
      return toSession(inquiry, hostedFlowUrl, sessionToken)
    },

    async processWebhook(
      headers: KycWebhookHeaders,
      body: string | Buffer,
    ): Promise<KycWebhookEvent> {
      verifyPersonaSignature(
        body,
        headerValue(headers, PERSONA_SIGNATURE_HEADER),
        webhookSecret(),
        toleranceSeconds,
      )

      let parsed: unknown
      try {
        parsed = JSON.parse(typeof body === 'string' ? body : body.toString('utf8'))
      } catch (_error) {
        throw new PersonaWebhookError(
          'invalid_payload',
          'Persona webhook payload is not valid JSON',
          _error,
        )
      }
      if (!isRecord(parsed)) {
        throw new PersonaWebhookError('invalid_payload', 'Persona webhook payload is not an object')
      }

      const eventAttributes = readRecord(readRecord(parsed, 'data'), 'attributes')
      const name = readString(eventAttributes, 'name')
      const mapped = mapWebhookEvent(name, requireApproval)
      if (!mapped) {
        throw new PersonaWebhookError(
          'unsupported_event',
          `Persona webhook event not supported: ${name ?? '(missing name)'}`,
        )
      }

      const inquiryData = readRecord(readRecord(eventAttributes, 'payload'), 'data')
      const sessionId = readString(inquiryData, 'id')
      if (!sessionId) {
        throw new PersonaWebhookError(
          'invalid_payload',
          'Persona webhook payload missing inquiry id',
        )
      }
      const attributes = readRecord(inquiryData, 'attributes')
      const note = decodeNote(readString(attributes, 'note'))

      const event: KycWebhookEvent = {
        type: mapped.type,
        sessionId,
        ...failureDetails(mapped.status),
        raw: { ...parsed },
      }
      const userId = readString(attributes, 'reference-id') ?? note.userId
      if (userId) event.userId = userId
      if (note.type) event.verificationType = note.type
      if (note.metadata) event.metadata = note.metadata
      return event
    },
  }
}

/**
 * The default Persona provider, configured entirely from `PERSONA_*`
 * environment variables (read on each call, so importing it is side-effect
 * free). Bond it at startup with `setProvider(provider)`.
 */
export const provider: PersonaKycProvider = createProvider()
