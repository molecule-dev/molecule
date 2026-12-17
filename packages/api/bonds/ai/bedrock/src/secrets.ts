/**
 * Amazon Bedrock secret definitions — self-registered at import time so the
 * runtime secrets registry (`@molecule/api-secrets`) can drive boot-time
 * configuration reports and actionable "not configured" errors.
 *
 * Content is derived MECHANICALLY from this package's mlcl registry secrets
 * entry (label/instructions/setupUrl/example) via the fleet formula, so
 * packages sharing a key register byte-identical definitions and
 * registration order never matters. The shared AWS keys (`AWS_REGION`,
 * `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) are copied byte for byte from
 * the other AWS bonds (SES, S3, SQS).
 *
 * @module
 */

import type { SecretDefinition } from '@molecule/api-secrets'
import { registerSecrets } from '@molecule/api-secrets'

/** Secret definitions read by the Amazon Bedrock AI bond. */
export const aiBedrockSecretDefinitions: SecretDefinition[] = [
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
      'AWS session token — Optional. Only for temporary credentials (STS AssumeRole, IAM Identity Center, an instance or task role): set it together with the access key ID and secret access key issued with it.',
    helpUrl:
      'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp_use-resources.html',
    required: false,
    example: '<temporary-aws-session-token>',
  },
  {
    key: 'BEDROCK_REGION',
    description:
      'Amazon Bedrock region — Optional. The region Bedrock requests go to when it differs from AWS_REGION (Bedrock serves each model only in some regions).',
    helpUrl: 'https://docs.aws.amazon.com/bedrock/latest/userguide/models-regions.html',
    required: false,
    example: 'us-west-2',
  },
  {
    key: 'BEDROCK_MODEL',
    description:
      'Amazon Bedrock default model — Optional. A model ID or inference profile ID from the Bedrock model catalog, used when a request names no model.',
    helpUrl: 'https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html',
    required: false,
    example: 'amazon.nova-lite-v1:0',
  },
  {
    key: 'BEDROCK_BASE_URL',
    description:
      'Amazon Bedrock Runtime base URL — Optional. Replaces https://bedrock-runtime.<region>.amazonaws.com for a VPC endpoint, a FIPS endpoint or a proxy; requests are still signed for the configured region.',
    helpUrl: 'https://docs.aws.amazon.com/general/latest/gr/bedrock.html',
    required: false,
    example: 'https://bedrock-runtime-fips.us-east-1.amazonaws.com',
  },
]

registerSecrets(aiBedrockSecretDefinitions)
