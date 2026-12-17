/**
 * Amazon SNS SMS secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters. `AWS_ACCESS_KEY_ID`,
 * `AWS_SECRET_ACCESS_KEY` and `AWS_REGION` are copied from the bonds that
 * already register them (`@molecule/api-emails-ses`, `@molecule/api-queue-sqs`).
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions used by the Amazon SNS SMS bond. */
export const smsSnsSecretDefinitions: SecretDefinition[] = [
  {
    key: 'AWS_ACCESS_KEY_ID',
    description:
      'AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.',
    helpUrl: 'https://console.aws.amazon.com/iam/',
    required: true,
    example: 'AKIA...',
  },
  {
    key: 'AWS_SECRET_ACCESS_KEY',
    description:
      'AWS secret access key — Shown once when creating the IAM access key — store it immediately.',
    helpUrl: 'https://console.aws.amazon.com/iam/',
    required: true,
  },
  {
    key: 'AWS_REGION',
    description: 'AWS region — The AWS region your resources live in.',
    required: true,
    example: 'us-east-1',
    default: 'us-east-1',
  },
  {
    key: 'AWS_SESSION_TOKEN',
    description:
      'AWS session token — Optional. Only for temporary credentials (STS AssumeRole, IAM Identity Center); leave unset for a long-lived IAM access key.',
    helpUrl:
      'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp_use-resources.html',
    required: false,
  },
  {
    key: 'AWS_SNS_SENDER_ID',
    description:
      'Amazon SNS sender ID — Optional. An alphanumeric sender ID (up to 11 characters) or an E.164 origination number you own in AWS; sender IDs work only in countries that support them and some require registration.',
    helpUrl:
      'https://docs.aws.amazon.com/sns/latest/dg/channels-sms-originating-identities-sender-ids.html',
    required: false,
    example: 'MyApp',
  },
  {
    key: 'AWS_SNS_SMS_TYPE',
    description:
      'Amazon SNS SMS type — Optional. Transactional (codes and alerts, best reliability) or Promotional (marketing, lowest cost); unset uses the account default from SNS text messaging preferences.',
    helpUrl: 'https://docs.aws.amazon.com/sns/latest/dg/sms_preferences.html',
    required: false,
    example: 'Transactional',
  },
  {
    key: 'AWS_SNS_BASE_URL',
    description:
      'Amazon SNS base URL — Optional. Overrides the regional endpoint https://sns.<region>.amazonaws.com, e.g. a VPC endpoint or LocalStack.',
    required: false,
    example: 'http://localhost:4566',
  },
]

registerSecrets(smsSnsSecretDefinitions)
