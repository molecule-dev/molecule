/**
 * AWS Secrets Manager API constants.
 *
 * @module
 */

/** Region used when neither the `region` option nor `AWS_REGION` is set. */
export const AWS_SECRETS_DEFAULT_REGION = 'us-east-1'

/**
 * AWS Secrets Manager endpoint for the default region (`us-east-1`). Other
 * regions derive theirs from `AWS_REGION` as
 * `https://secretsmanager.<region>.amazonaws.com` (`.amazonaws.com.cn` for the
 * `cn-` regions). Override with `AWS_SECRETS_BASE_URL` (or the `baseUrl`
 * option) for LocalStack, a VPC interface endpoint or a FIPS endpoint; requests
 * are still signed for `AWS_REGION`.
 */
export const AWS_SECRETS_DEFAULT_BASE_URL = 'https://secretsmanager.us-east-1.amazonaws.com'
