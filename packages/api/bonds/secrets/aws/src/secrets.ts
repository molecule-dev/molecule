/**
 * AWS Secrets Manager secret definitions — self-registered at import time so
 * the runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters.
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions required by the AWS Secrets Manager secrets bond. */
export const secretsAwsSecretDefinitions: SecretDefinition[] = [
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
      'AWS session token — Only for temporary credentials (STS AssumeRole, IAM Identity Center): set it together with the temporary access key ID and secret access key. Leave unset for an IAM user access key.',
    helpUrl:
      'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp_use-resources.html',
    required: false,
    example: '<temporary-aws-session-token>',
  },
  {
    key: 'AWS_SECRETS_PREFIX',
    description:
      'AWS Secrets Manager name prefix — Optional. Prepended to each key to form the secret name: with myapp/prod/, the key STRIPE_SECRET_KEY reads the secret myapp/prod/STRIPE_SECRET_KEY. Ignored when AWS_SECRETS_BUNDLE_ID is set.',
    helpUrl: 'https://console.aws.amazon.com/secretsmanager/',
    required: false,
    example: 'myapp/prod/',
  },
  {
    key: 'AWS_SECRETS_BUNDLE_ID',
    description:
      "AWS Secrets Manager bundle secret — Optional. Name or ARN of ONE secret that holds every key as a JSON object (the console's key/value secret type). When set, all keys are read from and written to that secret instead of one secret per key.",
    helpUrl: 'https://console.aws.amazon.com/secretsmanager/',
    required: false,
    example: 'myapp/prod',
  },
  {
    key: 'AWS_SECRETS_BASE_URL',
    description:
      'AWS Secrets Manager endpoint override — Optional. Leave unset to use https://secretsmanager.<AWS_REGION>.amazonaws.com; set it only for LocalStack, a VPC interface endpoint or a FIPS endpoint. Requests are still signed for AWS_REGION.',
    helpUrl: 'https://docs.aws.amazon.com/general/latest/gr/asm.html',
    required: false,
    example: 'http://localhost:4566',
  },
]

registerSecrets(secretsAwsSecretDefinitions)
