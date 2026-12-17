/**
 * Amazon SNS implementation of the molecule SMSProvider interface.
 *
 * Publishes SMS directly to phone numbers with the Amazon SNS Query API
 * (`Action=Publish`), signing each request with AWS Signature Version 4 via
 * `node:crypto` and sending it with the runtime's global `fetch` — no AWS
 * SDK.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'
import type { BulkSMSResult, SMSResult, SMSStatus } from '@molecule/api-sms'

import { type AwsCredentials, encodeRfc3986, signAwsRequest } from './sigv4.js'
import type {
  AwsSnsErrorBody,
  AwsSnsSMSConfig,
  AwsSnsSMSOptions,
  AwsSnsSMSProvider,
  AwsSnsSmsType,
} from './types.js'
import { parseErrorResponse, parsePublishMessageId } from './xml.js'

/** AWS region used when neither `config.region` nor `AWS_REGION` is set. */
export const AWS_SNS_DEFAULT_REGION = 'us-east-1'

/**
 * Amazon SNS endpoint for the default region. Override with `AWS_SNS_BASE_URL`
 * (or `config.baseUrl`); other regions use {@link awsSnsEndpointForRegion}.
 */
export const AWS_SNS_DEFAULT_BASE_URL = 'https://sns.us-east-1.amazonaws.com'

/** The SNS Query API version every request names. */
export const AWS_SNS_API_VERSION = '2010-03-31'

/** Default per-request timeout, in milliseconds. */
export const AWS_SNS_DEFAULT_TIMEOUT_MS = 30_000

/** Bond id reported to `trackBondFailure`. */
const BOND_ID = 'sms-sns'

/** SigV4 signing name of Amazon SNS. */
const SIGNING_SERVICE = 'sns'

/** Longest slice of a non-XML response body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 500

/** An E.164 phone number: `+`, a non-zero country code digit, at most 15 digits. */
const E164 = /^\+[1-9]\d{1,14}$/

/** A value made only of digits and phone punctuation — meant as a number, not a sender ID. */
const PHONE_LIKE = /^\+?[\d\s().-]+$/

/** An AWS region code such as `us-east-1`, `us-gov-west-1` or `cn-north-1`. */
const REGION_CODE = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/

/** An SNS error code safe to put in telemetry (a short identifier, never free text). */
const TELEMETRY_SAFE_CODE = /^[A-Za-z0-9._-]{1,64}$/

/** `AWS.SNS.SMS.SMSType` values by their lowercase spelling. */
const SMS_TYPES: Readonly<Record<string, AwsSnsSmsType>> = {
  transactional: 'Transactional',
  promotional: 'Promotional',
}

const logger = getLogger()

/** A message attribute sent as `MessageAttributes.entry.N` (`DataType=String`). */
type MessageAttribute = readonly [name: string, value: string]

/**
 * Returns the Amazon SNS endpoint of a region (`amazonaws.com.cn` for the
 * China regions).
 *
 * @param region - An AWS region code, e.g. `eu-west-1`.
 * @returns The endpoint URL, without a trailing slash.
 */
export function awsSnsEndpointForRegion(region: string): string {
  const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
  return `https://sns.${region}.${domain}`
}

/**
 * A non-2xx (or unreadable 2xx) response from the Amazon SNS API.
 *
 * `status` is the HTTP status, `code` is the SNS error code (e.g.
 * `InvalidParameter`, `Throttling`, `InvalidClientTokenId`,
 * `SignatureDoesNotMatch`) when the `<ErrorResponse>` carried one, and `body`
 * is the parsed `<Error>`. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: SNS's status describes OUR request to AWS (a 403 is a bad key
 * or missing `sns:Publish` permission, a 400 an unusable number), not the
 * caller's request to the app, so the API middleware must fall through to its
 * generic 500 rather than echo it.
 */
export class AwsSnsApiError extends Error {
  /** HTTP status of the SNS response. */
  readonly status: number
  /** SNS error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed `<Error>` element, when the response carried one. */
  readonly body: AwsSnsErrorBody | undefined

  /**
   * Builds the error from an SNS response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed `<Error>`, if the response carried one.
   * @param rawBody - The raw response text (quoted when there was no `<Error>`).
   * @param reason - Overrides the message detail (used for an unreadable 2xx body).
   */
  constructor(status: number, body: AwsSnsErrorBody | undefined, rawBody: string, reason?: string) {
    const detail =
      reason ??
      (body?.message || rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) || 'no response body')
    super(`Amazon SNS API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'AwsSnsApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * An invalid (not missing) Amazon SNS setting — an unknown `AWS_REGION`, a
 * malformed `AWS_SNS_BASE_URL`, an unsupported `AWS_SNS_SMS_TYPE` or a
 * non-E.164 `AWS_SNS_SENDER_ID` number. Fails every message the same way, so
 * `sendBulk()` rethrows it instead of recording per-recipient failures.
 */
export class AwsSnsConfigError extends Error {
  /**
   * Builds the error.
   *
   * @param message - What is wrong and how to fix it.
   * @param options - Standard error options (`cause`).
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AwsSnsConfigError'
  }
}

/**
 * Whether an error fails every message alike: the tagged config-missing error
 * from `@molecule/api-secrets`, or an {@link AwsSnsConfigError}.
 *
 * @param error - The caught value.
 * @returns `true` for a provider-wide configuration error.
 */
const isConfigError = (error: unknown): boolean =>
  error instanceof AwsSnsConfigError ||
  (typeof error === 'object' &&
    error !== null &&
    (error as { errorKey?: unknown }).errorKey === 'config.notConfigured')

/**
 * Reports an SNS HTTP failure to `trackBondFailure`. Only the HTTP status (in
 * the error name) and the SNS error code travel: SNS error messages can quote
 * the recipient's number, which must not reach telemetry.
 *
 * @param error - The SNS API error.
 */
const trackApiError = (error: AwsSnsApiError): void => {
  const name =
    error.status >= 200 && error.status < 300
      ? 'AwsSnsMalformedResponse'
      : `AwsSnsHttp${error.status}`
  trackBondFailure({
    bond: BOND_ID,
    operation: 'send',
    error: { name },
    ...(error.code && TELEMETRY_SAFE_CODE.test(error.code)
      ? { detail: `sns code ${error.code}` }
      : {}),
  })
}

/**
 * Describes a thrown value for an error message.
 *
 * @param error - The thrown value.
 * @returns Its message, or its string form.
 */
const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Serializes Query API parameters as an `application/x-www-form-urlencoded` body.
 *
 * @param params - Parameter name/value pairs, in order.
 * @returns The encoded body.
 * @throws {TypeError} When a value is not well-formed UTF-16 (an unpaired surrogate).
 */
const formEncode = (params: readonly (readonly [string, string])[]): string => {
  try {
    return params.map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join('&')
  } catch (error) {
    throw new TypeError(
      'Amazon SNS send() received text that is not valid Unicode (an unpaired surrogate). ' +
        'Remove the broken character from the message or sender.',
      { cause: error },
    )
  }
}

/**
 * Creates an Amazon SNS-backed SMS provider.
 *
 * Nothing is validated or read from the environment here (except a bad
 * `config.timeoutMs`), so `setProvider(createProvider())` always succeeds —
 * an app that selected SNS before filling in secrets still boots. `AWS_*`
 * variables are read on EVERY call, so a secret resolved after startup is
 * used on the next send; a missing access key or secret key throws the
 * tagged `config.notConfigured` error (HTTP 503) on first use.
 *
 * @param config - Optional explicit settings; omitted fields fall back to `AWS_*` env vars.
 * @returns An `SMSProvider` backed by Amazon SNS.
 * @throws {RangeError} When `config.timeoutMs` is not a positive finite number.
 */
export function createProvider(config: AwsSnsSMSConfig = {}): AwsSnsSMSProvider {
  const timeoutMs = config.timeoutMs ?? AWS_SNS_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Amazon SNS config.timeoutMs must be a positive number of milliseconds.')
  }

  /**
   * Resolves the signing credentials from config, then the environment. An
   * environment session token is used only with the environment's key pair.
   *
   * @returns The credentials.
   */
  const resolveCredentials = (): AwsCredentials => {
    const accessKeyId = config.accessKeyId || process.env.AWS_ACCESS_KEY_ID
    if (!accessKeyId) {
      // Tagged config-missing error → clean 503 + 'config.notConfigured'
      // instead of an opaque SNS 403 from an unsigned request.
      throw configNotConfiguredError('AWS_ACCESS_KEY_ID', 'SMS sending')
    }
    const secretAccessKey = config.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY
    if (!secretAccessKey) {
      throw configNotConfiguredError('AWS_SECRET_ACCESS_KEY', 'SMS sending')
    }
    const sessionToken = config.accessKeyId
      ? config.sessionToken
      : config.sessionToken || process.env.AWS_SESSION_TOKEN
    return sessionToken
      ? { accessKeyId, secretAccessKey, sessionToken }
      : { accessKeyId, secretAccessKey }
  }

  /**
   * Resolves and validates the region from config, then the environment, then the default.
   *
   * @returns The region code.
   */
  const resolveRegion = (): string => {
    const region = (config.region || process.env.AWS_REGION || AWS_SNS_DEFAULT_REGION).trim()
    if (!REGION_CODE.test(region)) {
      throw new AwsSnsConfigError(
        `AWS_REGION "${region}" is not an AWS region code. Use one such as "us-east-1" or "eu-west-1".`,
      )
    }
    return region
  }

  /**
   * Resolves and validates the endpoint from config, then the environment,
   * then the region's public SNS endpoint.
   *
   * @param region - The resolved region.
   * @returns The endpoint URL.
   */
  const resolveEndpoint = (region: string): URL => {
    const raw = config.baseUrl || process.env.AWS_SNS_BASE_URL || awsSnsEndpointForRegion(region)
    let url: URL
    try {
      url = new URL(raw)
    } catch (error) {
      throw new AwsSnsConfigError(
        `AWS_SNS_BASE_URL "${raw}" is not a valid URL. Use a full URL such as "https://sns.us-east-1.amazonaws.com", or unset it.`,
        { cause: error },
      )
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new AwsSnsConfigError(`AWS_SNS_BASE_URL must be an http(s) URL; got "${url.protocol}".`)
    }
    return url
  }

  /**
   * Resolves the SMS type from the message options, then config, then the
   * environment. Spelling is case-insensitive.
   *
   * @param options - The send options.
   * @returns The canonical SMS type, or `undefined` to use the account default.
   */
  const resolveSmsType = (options: AwsSnsSMSOptions): AwsSnsSmsType | undefined => {
    const candidates: readonly (readonly [string | undefined, string])[] = [
      [options.smsType, 'options.smsType'],
      [config.smsType, 'config.smsType'],
      [process.env.AWS_SNS_SMS_TYPE, 'AWS_SNS_SMS_TYPE'],
    ]
    for (const [value, source] of candidates) {
      if (!value) continue
      const smsType = SMS_TYPES[value.trim().toLowerCase()]
      if (smsType) return smsType
      const problem = `${source} "${value}" is not an Amazon SNS SMS type. Use "Transactional" or "Promotional".`
      throw source === 'options.smsType' ? new TypeError(problem) : new AwsSnsConfigError(problem)
    }
    return undefined
  }

  /**
   * Resolves the sender from the message options, then config, then the
   * environment. A phone number must be E.164 and is sent as
   * `AWS.MM.SMS.OriginationNumber`; anything else is an alphanumeric sender
   * ID sent as `AWS.SNS.SMS.SenderID`.
   *
   * @param options - The send options.
   * @returns The sender message attribute, or `undefined` to let SNS choose.
   */
  const resolveSender = (options: AwsSnsSMSOptions): MessageAttribute | undefined => {
    const candidates: readonly (readonly [string | undefined, string])[] = [
      [options.from, 'options.from'],
      [config.senderId, 'config.senderId'],
      [process.env.AWS_SNS_SENDER_ID, 'AWS_SNS_SENDER_ID'],
    ]
    for (const [raw, source] of candidates) {
      const value = raw?.trim()
      if (!value) continue
      if (!PHONE_LIKE.test(value)) return ['AWS.SNS.SMS.SenderID', value]
      if (E164.test(value)) return ['AWS.MM.SMS.OriginationNumber', value]
      const problem =
        `${source} "${value}" looks like a phone number but is not in E.164 format. ` +
        'Use "+" then the country code and number with no spaces or dashes, e.g. "+15551234567", ' +
        'or an alphanumeric sender ID such as "MyApp".'
      throw source === 'options.from' ? new TypeError(problem) : new AwsSnsConfigError(problem)
    }
    return undefined
  }

  /**
   * Signs and sends one `Publish` request. Vendor HTTP errors and network
   * failures are reported to `trackBondFailure` before they are thrown.
   *
   * @param body - The form-encoded request body.
   * @param credentials - The signing credentials.
   * @param region - The signing region.
   * @returns The SNS message id.
   */
  const publish = async (
    body: string,
    credentials: AwsCredentials,
    region: string,
  ): Promise<string> => {
    const url = resolveEndpoint(region)
    const headers = signAwsRequest({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body,
      region,
      service: SIGNING_SERVICE,
      credentials,
    })

    let response: Response
    let text: string
    try {
      response = await fetch(url.href, {
        method: 'POST',
        // A redirect would replay the signed request (and session token) to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        body,
      })
      text = await response.text()
    } catch (error) {
      trackBondFailure({ bond: BOND_ID, operation: 'send', error })
      throw new Error(`Amazon SNS send request failed: ${describe(error)}`, { cause: error })
    }

    if (!response.ok) {
      const apiError = new AwsSnsApiError(response.status, parseErrorResponse(text), text)
      trackApiError(apiError)
      throw apiError
    }

    const messageId = parsePublishMessageId(text)
    if (!messageId) {
      const apiError = new AwsSnsApiError(
        response.status,
        undefined,
        text,
        'the response carried no PublishResult MessageId',
      )
      trackApiError(apiError)
      throw apiError
    }
    return messageId
  }

  const provider: AwsSnsSMSProvider = {
    async send(to, message, options = {}): Promise<SMSResult> {
      if (typeof to !== 'string' || !E164.test(to)) {
        throw new TypeError(
          'Amazon SNS send() needs the recipient phone number in E.164 format, e.g. "+15551234567" ' +
            '("+", country code and number, no spaces or dashes).',
        )
      }
      if (typeof message !== 'string' || !message.trim()) {
        throw new TypeError('Amazon SNS send() needs a non-empty message body.')
      }
      if (options.scheduledAt) {
        throw new TypeError(
          'Amazon SNS cannot schedule SMS: options.scheduledAt is not supported. ' +
            'Call send() at the desired time from a job scheduler instead.',
        )
      }
      if (options.callbackUrl) {
        throw new TypeError(
          'Amazon SNS has no per-message delivery callbacks: options.callbackUrl is not supported. ' +
            'Turn on SMS delivery status logging in the SNS console to get delivery events in CloudWatch Logs.',
        )
      }

      const credentials = resolveCredentials()
      const region = resolveRegion()

      const attributes: MessageAttribute[] = []
      const sender = resolveSender(options)
      if (sender) attributes.push(sender)
      const smsType = resolveSmsType(options)
      if (smsType) attributes.push(['AWS.SNS.SMS.SMSType', smsType])

      const params: (readonly [string, string])[] = [
        ['Action', 'Publish'],
        ['Version', AWS_SNS_API_VERSION],
        ['PhoneNumber', to],
        ['Message', message],
      ]
      attributes.forEach(([name, value], index) => {
        const entry = `MessageAttributes.entry.${index + 1}`
        params.push(
          [`${entry}.Name`, name],
          [`${entry}.Value.DataType`, 'String'],
          [`${entry}.Value.StringValue`, value],
        )
      })

      const id = await publish(formEncode(params), credentials, region)
      // SNS accepted the message for delivery; it reports no further status.
      return { id, status: 'queued', to }
    },

    async sendBulk(messages): Promise<BulkSMSResult> {
      const results: SMSResult[] = []
      let successful = 0
      let failed = 0

      for (const [index, msg] of messages.entries()) {
        try {
          const result = await provider.send(msg.to, msg.message, msg.options)
          results.push(result)
          if (result.status === 'failed') {
            failed += 1
          } else {
            successful += 1
          }
        } catch (error) {
          // A missing or invalid setting fails every message the same way:
          // surface it instead of reporting N quiet per-recipient failures.
          if (isConfigError(error)) throw error
          logger.warn('Amazon SNS SMS send failed for one bulk recipient', { index, error })
          results.push({ id: '', status: 'failed', to: msg.to })
          failed += 1
        }
      }

      return { results, total: messages.length, successful, failed }
    },

    async getStatus(messageId): Promise<SMSStatus> {
      void messageId
      throw new Error(
        'Amazon SNS does not support SMS status polling: it has no API to look up a message by id. ' +
          'Turn on SMS delivery status logging in the SNS console (text messaging preferences) ' +
          'and read delivery events from CloudWatch Logs instead.',
      )
    },
  }

  return provider
}
