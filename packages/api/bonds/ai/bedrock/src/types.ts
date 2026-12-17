/**
 * Amazon Bedrock provider configuration and Converse API wire types.
 *
 * @module
 */

import type { AiRateLimitCallback } from '@molecule/api-ai'

/**
 * Amazon Bedrock provider configuration. Every field is optional: what is left
 * out is read from the environment on EACH request, never at import or
 * construction time.
 */
export interface BedrockConfig {
  /** AWS access key ID (defaults to `process.env.AWS_ACCESS_KEY_ID`). */
  accessKeyId?: string
  /** AWS secret access key (defaults to `process.env.AWS_SECRET_ACCESS_KEY`). */
  secretAccessKey?: string
  /** Session token for temporary credentials (defaults to `process.env.AWS_SESSION_TOKEN`). */
  sessionToken?: string
  /** AWS region (defaults to `BEDROCK_REGION`, then `AWS_REGION`, then `us-east-1`). */
  region?: string
  /** Default model or inference profile id (defaults to `BEDROCK_MODEL`, then `amazon.nova-lite-v1:0`). */
  defaultModel?: string
  /** Default max output tokens (4096 when unset). */
  maxTokens?: number
  /** Default sampling temperature (the model's own default when unset). */
  temperature?: number
  /** Override the Bedrock Runtime base URL (defaults to `BEDROCK_BASE_URL`, then the regional endpoint). */
  baseUrl?: string
  /** The bond's own deadline per call in milliseconds when the caller passes no signal (default 5 minutes). */
  timeoutMs?: number
  /** Called on each throttled/unavailable upstream response, before any retry sleep. */
  onRateLimit?: AiRateLimitCallback
}

/** AWS credentials a request is signed with. */
export interface BedrockCredentials {
  /** AWS access key ID. */
  accessKeyId: string
  /** AWS secret access key. */
  secretAccessKey: string
  /** Session token, for temporary (STS) credentials only. */
  sessionToken?: string
}

/** Environment variables read by this provider. */
export interface ProcessEnv {
  /** AWS access key ID (required unless `config.accessKeyId` is passed). */
  AWS_ACCESS_KEY_ID: string
  /** AWS secret access key (required unless `config.secretAccessKey` is passed). */
  AWS_SECRET_ACCESS_KEY: string
  /** AWS region. Defaults to `us-east-1`. */
  AWS_REGION?: string
  /** Session token for temporary credentials. */
  AWS_SESSION_TOKEN?: string
  /** Bedrock-specific region; wins over `AWS_REGION`. */
  BEDROCK_REGION?: string
  /** Default model or inference profile id. Defaults to `amazon.nova-lite-v1:0`. */
  BEDROCK_MODEL?: string
  /** Base URL override. Defaults to `https://bedrock-runtime.<region>.amazonaws.com`. */
  BEDROCK_BASE_URL?: string
}

/** A base64-encoded media payload, as Converse takes it over REST. */
export interface BedrockBytesSource {
  /** Base64-encoded bytes. */
  bytes: string
}

/** One Converse message content block, as this bond sends it. */
export type BedrockContentBlock =
  | { text: string }
  | { image: { format: string; source: BedrockBytesSource } }
  | { document: { format: string; name: string; source: BedrockBytesSource } }
  | { audio: { format: string; source: BedrockBytesSource } }
  | { video: { format: string; source: BedrockBytesSource } }
  | { toolUse: { toolUseId: string; name: string; input: Record<string, unknown> } }
  | { toolResult: { toolUseId: string; content: Array<{ text: string }> } }
  | { reasoningContent: { reasoningText: { text: string; signature: string } } }
  | { cachePoint: { type: 'default' } }

/** One Converse message. */
export interface BedrockMessage {
  /** Converse has no system role in `messages`; system text goes in `system`. */
  role: 'user' | 'assistant'
  /** The message content, never empty. */
  content: BedrockContentBlock[]
}

/** One Converse system prompt block. */
export type BedrockSystemBlock = { text: string } | { cachePoint: { type: 'default' } }

/** One Converse tool entry. */
export type BedrockTool =
  | {
      toolSpec: {
        name: string
        description?: string
        inputSchema: { json: Record<string, unknown> }
      }
    }
  | { cachePoint: { type: 'default' } }

/** Converse tool choice. */
export type BedrockToolChoice =
  { auto: Record<string, never> } | { any: Record<string, never> } | { tool: { name: string } }

/** Converse `toolConfig`. */
export interface BedrockToolConfig {
  /** The tools the model may call. */
  tools: BedrockTool[]
  /** Whether (and which) tool the model must call; omitted for `auto`. */
  toolChoice?: BedrockToolChoice
}

/** Converse `inferenceConfig`. */
export interface BedrockInferenceConfig {
  /** Output-token limit. */
  maxTokens?: number
  /** Sampling temperature. */
  temperature?: number
  /** Nucleus sampling cutoff. */
  topP?: number
  /** Sequences that end the reply (at most 4). */
  stopSequences?: string[]
  /** Other keys passed through `extraBody.inferenceConfig`. */
  [key: string]: unknown
}

/** The JSON body of a Converse / ConverseStream request. */
export interface BedrockConverseRequest {
  /** The conversation, alternating user and assistant turns. */
  messages: BedrockMessage[]
  /** System prompt blocks. */
  system?: BedrockSystemBlock[]
  /** Inference parameters. */
  inferenceConfig: BedrockInferenceConfig
  /** Tools and tool choice. */
  toolConfig?: BedrockToolConfig
  /** Key-value pairs recorded with the invocation (filterable in Bedrock invocation logs). */
  requestMetadata?: Record<string, string>
  /** Other Converse fields passed through `extraBody` (`additionalModelRequestFields`, `guardrailConfig`, …). */
  [key: string]: unknown
}

/** The JSON body of a Bedrock error response. */
export interface BedrockErrorBody {
  /** The service's explanation. */
  message?: string
  /** The error type from the body (`__type`), when the response carried one. */
  type?: string
}
