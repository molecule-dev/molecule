/**
 * AWS SES inbound-email provider for molecule.dev.
 *
 * Implements `@molecule/api-emails-inbound`'s `InboundEmailProvider`
 * interface against AWS SES Inbound's SNS-delivery format. Validates SNS
 * notification signatures by fetching the publisher cert from an Amazon SNS
 * host (`sns.<region>.amazonaws.com`), parses the SES `mail` + `content`
 * fields, and decodes the embedded RFC 822 message via `mailparser`.
 *
 * Outbound replies compose onto the bonded `@molecule/api-emails`
 * transport (typically `@molecule/api-emails-ses`) — this package does not
 * reimplement SMTP / SES SendEmail.
 *
 * @remarks
 * Verification is FAIL-CLOSED on publisher identity. An SNS signature only
 * proves that *some* AWS account published the message, so a notification is
 * accepted only when it is pinned to YOUR infrastructure: either
 * `AWS_SES_INBOUND_TOPIC_ARN` is set and exactly matches the payload's
 * `TopicArn`, or `AWS_SES_INBOUND_ACCOUNT_ID` is set and matches the
 * publisher's 12-digit AWS account id (the account field of the SNS-signed
 * `TopicArn`). When NEITHER is configured, `verifySignature` throws a tagged
 * `config.notConfigured` (503) error instead of accepting any validly-signed
 * SNS message — without a pin, any AWS account could forge inbound mail into
 * your app. Configure at least one of the two in `api/.env`; the topic ARN is
 * the tighter pin.
 *
 * The signing certificate is taken only from Amazon SNS's own host. The
 * sender chooses the certificate URL, and the rest of `amazonaws.com`
 * includes hosts that serve their users' own uploads (S3 buckets, API
 * Gateway stages), where a sender could host a certificate of their own and
 * sign with it. The allowed hosts are fixed; there is no setting to widen
 * them.
 *
 * The (uncached) signing-certificate fetch is bounded to a 5 second
 * timeout — a hanging/slow `SigningCertURL` endpoint fails fast into a
 * `false` verification result instead of stalling the webhook handler for
 * `fetch`'s much longer default. Once a cert is fetched it is cached
 * in-process, so this only affects the first verification against a given
 * `SigningCertURL`.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-emails-inbound'
 * import { provider as sesInbound } from '@molecule/api-emails-inbound-ses'
 *
 * setProvider(sesInbound)
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './utilities.js'
