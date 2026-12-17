/**
 * Amazon SNS SMS provider configuration, option and wire types.
 *
 * @module
 */

import type {
  BulkSMSMessage,
  BulkSMSResult,
  SMSOptions,
  SMSProvider,
  SMSResult,
  SMSStatus,
} from '@molecule/api-sms'

/**
 * Amazon SNS SMS routing class (the `AWS.SNS.SMS.SMSType` message attribute).
 * `Transactional` is optimized for reliability (OTPs, alerts);
 * `Promotional` for cost (marketing).
 */
export type AwsSnsSmsType = 'Transactional' | 'Promotional'

/**
 * Configuration for the Amazon SNS SMS provider. Every field is optional: an
 * omitted field falls back to its environment variable, which is read on
 * EVERY call (never cached), so secrets resolved after startup are honored.
 */
export interface AwsSnsSMSConfig {
  /** AWS access key ID. Falls back to `process.env.AWS_ACCESS_KEY_ID`. */
  accessKeyId?: string

  /** AWS secret access key. Falls back to `process.env.AWS_SECRET_ACCESS_KEY`. */
  secretAccessKey?: string

  /**
   * AWS session token for temporary credentials. Falls back to
   * `process.env.AWS_SESSION_TOKEN` ONLY when `accessKeyId` is not set here
   * (an environment session token belongs to the environment's key pair).
   */
  sessionToken?: string

  /** AWS region, e.g. `eu-west-1`. Falls back to `process.env.AWS_REGION`, then `us-east-1`. */
  region?: string

  /**
   * Default sender: an alphanumeric sender ID (sent as `AWS.SNS.SMS.SenderID`)
   * or an E.164 origination number (sent as `AWS.MM.SMS.OriginationNumber`).
   * Falls back to `process.env.AWS_SNS_SENDER_ID`.
   */
  senderId?: string

  /** Default SMS type. Falls back to `process.env.AWS_SNS_SMS_TYPE`, then the account default. */
  smsType?: AwsSnsSmsType

  /** API base URL. Falls back to `process.env.AWS_SNS_BASE_URL`, then `https://sns.<region>.amazonaws.com`. */
  baseUrl?: string

  /** Per-request timeout in milliseconds. Defaults to 30 000. */
  timeoutMs?: number
}

/**
 * Amazon SNS send options: the core `SMSOptions` plus the SNS SMS type.
 * Plain `SMSOptions` (what `@molecule/api-sms`'s `send()` passes) remain valid.
 *
 * `from` is an alphanumeric sender ID or an E.164 origination number.
 * `scheduledAt` and `callbackUrl` are NOT supported by Amazon SNS and throw.
 */
export interface AwsSnsSMSOptions extends SMSOptions {
  /** SMS type for this message, overriding config and env. */
  smsType?: AwsSnsSmsType
}

/**
 * One message in an Amazon SNS bulk send — a core `BulkSMSMessage` whose
 * options may carry the SNS SMS type.
 */
export interface AwsSnsBulkSMSMessage extends BulkSMSMessage {
  /** Per-message send options. */
  options?: AwsSnsSMSOptions
}

/**
 * The `SMSProvider` returned by `createProvider()`. Assignable to the core
 * interface; its `send()`/`sendBulk()` additionally accept SNS options.
 */
export interface AwsSnsSMSProvider extends SMSProvider {
  /**
   * Publishes one SMS directly to a phone number with SNS `Publish`.
   *
   * @param to - Recipient phone number in E.164 format.
   * @param message - Message body text.
   * @param options - Core send options plus the SNS SMS type.
   * @returns The SNS message id, status `'queued'` and recipient.
   */
  send(to: string, message: string, options?: AwsSnsSMSOptions): Promise<SMSResult>

  /**
   * Sends messages one after another, recording each failure as a failed result.
   *
   * @param messages - Messages to send.
   * @returns Aggregated results for the batch.
   */
  sendBulk(messages: AwsSnsBulkSMSMessage[]): Promise<BulkSMSResult>

  /**
   * Always throws: Amazon SNS has no API to look up an SMS's delivery status
   * (delivery events go to CloudWatch Logs once delivery status logging is on).
   *
   * @param messageId - The id `send()` returned.
   * @returns Never resolves; always rejects.
   */
  getStatus(messageId: string): Promise<SMSStatus>
}

/**
 * The `<Error>` element of an Amazon SNS `<ErrorResponse>`.
 */
export interface AwsSnsErrorBody {
  /** `Sender` (our request was wrong) or `Receiver` (an SNS-side fault). */
  type?: string

  /** Machine-readable error code, e.g. `InvalidParameter`, `Throttling`, `InvalidClientTokenId`. */
  code?: string

  /** Human-readable error message. */
  message?: string

  /** The SNS request id, for AWS support. */
  requestId?: string
}
