/**
 * Type definitions for the AWS SES inbound-emails provider.
 *
 * @module
 */

export type {
  InboundEmail,
  InboundEmailAttachment,
  InboundEmailProvider,
  InboundEmailReply,
  InboundEmailReplyResult,
} from '@molecule/api-emails-inbound'

/**
 * Shape of an Amazon SNS notification (or SubscriptionConfirmation /
 * UnsubscribeConfirmation) payload, as POSTed to a subscribed HTTPS
 * endpoint. Only the fields used by this bond are typed here.
 *
 * @see https://docs.aws.amazon.com/sns/latest/dg/sns-message-and-json-formats.html
 */
export interface SnsNotificationPayload {
  /**
   * Discriminates the kind of message: `Notification`,
   * `SubscriptionConfirmation`, or `UnsubscribeConfirmation`.
   */
  Type: string

  /** A unique UUID for the message. */
  MessageId: string

  /**
   * The notification topic ARN. Its account-id field is part of the
   * SNS-signed canonical string, and the signature is only trusted when it
   * was made with a certificate from an Amazon SNS host — so once
   * `verifySignature` accepts a message, the account id here is Amazon's own
   * statement of which account owns the topic. It is the source for
   * `AWS_SES_INBOUND_ACCOUNT_ID` pinning.
   */
  TopicArn?: string

  /**
   * Subject line as supplied by the publisher. Optional for notifications.
   */
  Subject?: string

  /** Message payload (string). For SES notifications this is JSON. */
  Message: string

  /** ISO 8601 timestamp when the message was published. */
  Timestamp: string

  /** Signature version. AWS SNS supports `1` (SHA1) and `2` (SHA256). */
  SignatureVersion: string

  /** Base64-encoded signature over the canonical string. */
  Signature: string

  /**
   * URL of the X.509 PEM cert used to sign the message. Accepted only when it
   * is HTTPS on an Amazon SNS host (`sns.<region>.amazonaws.com`, or the
   * `.com.cn` form in China) and names a `.pem` file. The sender chooses this
   * URL, and the rest of `amazonaws.com` includes hosts that serve their
   * users' own uploads, where a sender could host a certificate of their own.
   */
  SigningCertURL: string

  /** Confirmation token (only on SubscriptionConfirmation messages). */
  Token?: string

  /** Subscribe URL (only on SubscriptionConfirmation messages). */
  SubscribeURL?: string

  /** Unsubscribe URL (only on Notification / UnsubscribeConfirmation). */
  UnsubscribeURL?: string
}

/**
 * Shape of the JSON payload SES publishes to SNS for inbound-email
 * notifications. Only the fields used by this bond are typed; SES emits a
 * superset including `verdicts`, `dkim`, etc.
 *
 * @see https://docs.aws.amazon.com/ses/latest/dg/receiving-email-notifications-contents.html
 */
export interface SesInboundNotificationMessage {
  /** Notification kind. We expect `Received` for inbound mail. */
  notificationType: string

  /** Metadata about the SES `mail` object. */
  mail: {
    /** ISO timestamp SES received the message. */
    timestamp: string
    /** Sender as decoded by SES. */
    source: string
    /** SES-assigned message ID. */
    messageId: string
    /** Envelope-recipient list. */
    destination: string[]
    /** Common headers SES extracts from the message. */
    commonHeaders?: {
      from?: string[]
      to?: string[]
      cc?: string[]
      bcc?: string[]
      subject?: string
      messageId?: string
      inReplyTo?: string
      references?: string
    }
    /**
     * All raw headers SES extracted, when `headersTruncated` is `false`.
     */
    headers?: Array<{ name: string; value: string }>
  }

  /**
   * Raw RFC 822 message content, base64-encoded, present when the SES
   * receipt rule includes the message content. Absent for header-only
   * notifications.
   */
  content?: string
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace NodeJS {
    /**
     * Process Env interface — AWS SES Inbound shares credentials with the
     * outbound `@molecule/api-emails-ses` bond. The SNS signing certificate
     * is fetched at verification time; no signing key is held locally.
     */
    export interface ProcessEnv {
      /**
       * Optional explicit SNS topic ARN. When set, notifications whose
       * `TopicArn` does not match are rejected.
       */
      AWS_SES_INBOUND_TOPIC_ARN?: string

      /**
       * Optional AWS account id (12 digits). When set, notifications are
       * accepted only when the publisher account matches — the account field
       * of the signed `TopicArn`. Together with
       * `AWS_SES_INBOUND_TOPIC_ARN` this is the fail-closed origin pin: when
       * NEITHER is configured, `verifySignature` throws a tagged
       * configuration error instead of accepting any validly-signed SNS
       * message (which would admit cross-account forgery).
       */
      AWS_SES_INBOUND_ACCOUNT_ID?: string

      /**
       * Not read. It used to replace the hosts the SNS signing certificate is
       * accepted from, and the old default (`.amazonaws.com`) included AWS
       * endpoints that serve their users' own uploads. The allowed hosts are
       * fixed now; a deployment that still sets this gets the fixed rule.
       *
       * @deprecated
       */
      AWS_SNS_SIGNING_CERT_HOSTNAME_SUFFIXES?: string
    }
  }
}
