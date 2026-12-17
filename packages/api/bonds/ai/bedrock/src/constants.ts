/**
 * Amazon Bedrock endpoint and request defaults.
 *
 * @module
 */

/** The AWS region used when neither `BEDROCK_REGION` nor `AWS_REGION` is set. */
export const BEDROCK_DEFAULT_REGION = 'us-east-1'

/**
 * The Bedrock Runtime endpoint in the default region. Other regions use
 * `https://bedrock-runtime.<region>.amazonaws.com`; override the whole URL with
 * `BEDROCK_BASE_URL` (a VPC endpoint, a FIPS endpoint or a proxy).
 */
export const BEDROCK_DEFAULT_BASE_URL = 'https://bedrock-runtime.us-east-1.amazonaws.com'

/** The service name Bedrock Runtime requests are signed for (SigV4 credential scope). */
export const BEDROCK_SIGNING_SERVICE = 'bedrock'

/**
 * The model used when a request names none and `BEDROCK_MODEL` is unset:
 * Amazon Nova Lite, which supports the Converse API, streaming and tool use and
 * is invocable on demand in `us-east-1` without an inference profile.
 */
export const BEDROCK_DEFAULT_MODEL = 'amazon.nova-lite-v1:0'

/** Output-token limit sent when neither the request nor the config sets one. */
export const BEDROCK_DEFAULT_MAX_TOKENS = 4096

/** The bond's own deadline for one call (every attempt plus the stream) when the caller passes no signal. */
export const BEDROCK_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

/** How many times a throttled (429) or unavailable (503) request is sent again. */
export const BEDROCK_MAX_RETRIES = 3

/** The most stop sequences the Converse API accepts in `inferenceConfig.stopSequences`. */
export const BEDROCK_MAX_STOP_SEQUENCES = 4
