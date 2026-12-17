/**
 * Groq AI provider configuration and wire types.
 *
 * @module
 */

import type { AIConfig, AiRateLimitCallback } from '@molecule/api-ai'

/**
 * Groq provider configuration. Every field is optional: without it the value
 * comes from the environment, read on each request.
 */
export interface GroqConfig extends AIConfig {
  /** Override the API key (defaults to `process.env.GROQ_API_KEY`, read on each request). */
  apiKey?: string
  /**
   * Default model when a request names none (defaults to `process.env.GROQ_MODEL`,
   * then `GROQ_DEFAULT_MODEL`).
   */
  defaultModel?: string
  /** Default maximum output tokens (`max_completion_tokens`). Defaults to 4096. */
  maxTokens?: number
  /** Default sampling temperature (0 to 2). Omitted from the request when unset. */
  temperature?: number
  /**
   * Override the API base URL (defaults to `process.env.GROQ_BASE_URL`, then
   * `GROQ_DEFAULT_BASE_URL`). Include the version path, e.g. `https://gateway.example.com/openai/v1`.
   */
  baseUrl?: string
  /** Called on each rate-limited or overloaded response (429, 498, 503), before any retry wait. */
  onRateLimit?: AiRateLimitCallback
  /** How many times a rate-limited or overloaded chat request is sent again. Defaults to 3. */
  maxRetries?: number
  /**
   * Deadline in milliseconds for a request whose caller passed no `signal`.
   * Defaults to 5 minutes.
   */
  timeoutMs?: number
}

/**
 * Options for `listModels()`. Every field is optional.
 */
export interface GroqListModelsOptions {
  /** Override the API key (defaults to `process.env.GROQ_API_KEY`, read on each call). */
  apiKey?: string
  /** Override the API base URL (defaults to `process.env.GROQ_BASE_URL`, then `GROQ_DEFAULT_BASE_URL`). */
  baseUrl?: string
  /** Deadline in milliseconds when no `signal` is passed. Defaults to 30 seconds. */
  timeoutMs?: number
  /** Abort signal to cancel the request. */
  signal?: AbortSignal
}

/**
 * The `error` object of a non-2xx Groq response, as Groq sent it.
 */
export interface GroqErrorBody {
  /** Groq's description of the failure. */
  message?: string
  /** Error category, e.g. `invalid_request_error`, `tokens`, `requests`. */
  type?: string
  /** Machine-readable code, e.g. `rate_limit_exceeded`, `model_not_found`, `tool_use_failed`. */
  code?: string
  /** The model output Groq rejected, sent with `tool_use_failed` and `json_validate_failed`. */
  failed_generation?: string
}

/**
 * One model from Groq's `GET /models`, with camelCase field names.
 */
export interface GroqModel {
  /** The model id to pass as `ChatParams.model`, e.g. `openai/gpt-oss-120b`. */
  id: string
  /** The organization that owns the model, e.g. `OpenAI`, `Meta`. */
  ownedBy?: string
  /** Unix timestamp (seconds) of when the model was created. */
  created?: number
  /** Whether the model currently accepts requests. */
  active?: boolean
  /** Context window in tokens (input plus output). */
  contextWindow?: number
  /** The most output tokens one completion can have. */
  maxCompletionTokens?: number
}

/** Environment variables read by this provider. */
export interface ProcessEnv {
  /** Groq API key (required unless `config.apiKey` is passed). */
  GROQ_API_KEY: string
  /** Default model id. Defaults to `openai/gpt-oss-120b`. */
  GROQ_MODEL?: string
  /** Base URL override (for proxies and gateways). Defaults to `https://api.groq.com/openai/v1`. */
  GROQ_BASE_URL?: string
}
