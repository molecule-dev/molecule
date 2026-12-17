/**
 * Amazon SNS SMS provider for molecule.dev.
 *
 * Implements the `@molecule/api-sms` interface by publishing SMS directly to
 * phone numbers with the Amazon SNS Query API (`Action=Publish`). Requests
 * are signed with AWS Signature Version 4 using `node:crypto` and sent with
 * the global `fetch` — no AWS SDK, zero third-party dependencies.
 *
 * @example
 * ```typescript
 * import { send, setProvider } from '@molecule/api-sms'
 * import { createProvider } from '@molecule/api-sms-sns'
 *
 * // Bond at startup. AWS_* env vars are read on every call, so this never throws.
 * setProvider(createProvider())
 *
 * // Recipients must be E.164. SNS only accepts the message: status is 'queued'.
 * const result = await send('+15551234567', 'Your code is 123456')
 * console.log(result.id, result.status)
 *
 * // Explicit settings, and a per-message SMS type.
 * const sns = createProvider({ region: 'eu-west-1', senderId: 'MyApp', smsType: 'Transactional' })
 * await sns.send('+447700900123', 'Your order has shipped', { smsType: 'Promotional' })
 * ```
 *
 * @remarks
 * - `getStatus()` always throws: SNS has no API to look up an SMS by id.
 *   Turn on SMS delivery status logging (SNS console, text messaging
 *   preferences) and read delivery events from CloudWatch Logs instead.
 * - `options.scheduledAt` and `options.callbackUrl` throw a `TypeError`: SNS
 *   cannot schedule SMS and has no per-message delivery webhook. Delay
 *   dispatch with a job scheduler.
 * - `send()` returns status `'queued'`: SNS accepted the message, not that it
 *   was delivered.
 * - New AWS accounts are in the SMS sandbox and can only text verified
 *   destination numbers until production access is granted. The default
 *   monthly SMS spend limit is USD 1.00; sending fails once it is reached.
 * - The IAM identity needs `sns:Publish` on resource `*` (publishing to a
 *   phone number has no topic ARN). SMS is offered only in some regions.
 * - `options.from` / `AWS_SNS_SENDER_ID` is an alphanumeric sender ID (sent
 *   as `AWS.SNS.SMS.SenderID`; only some countries support it, some require
 *   registration) or an E.164 origination number you own in that region
 *   (sent as `AWS.MM.SMS.OriginationNumber`).
 * - A message over 140 bytes is split into several billed parts.
 * - Missing `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` throws the tagged
 *   `config.notConfigured` error (HTTP 503) on first send, never at bond
 *   time. SNS HTTP errors throw `AwsSnsApiError` (`status`, `code`, `body`),
 *   which the API reports as a 500. An invalid `AWS_REGION`,
 *   `AWS_SNS_BASE_URL`, `AWS_SNS_SMS_TYPE` or numeric `AWS_SNS_SENDER_ID`
 *   throws `AwsSnsConfigError`.
 * - `AWS_SESSION_TOKEN` is used only with the environment's key pair, never
 *   with an `accessKeyId` passed to `createProvider()`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
