/**
 * Mistral AI provider configuration and public data shapes.
 *
 * @module
 */

import type { AiRateLimitCallback } from '@molecule/api-ai'

/**
 * Mistral provider configuration. Every field is optional: a field left unset
 * is read from the environment on each call, so a secret resolved into
 * `process.env` after startup is the value the next request uses.
 */
export interface MistralConfig {
  /** Override the API key (defaults to `process.env.MISTRAL_API_KEY`). */
  apiKey?: string
  /**
   * Model used when a chat call names none (defaults to
   * `process.env.MISTRAL_MODEL`, then `MISTRAL_DEFAULT_MODEL`).
   */
  defaultModel?: string
  /** Max output tokens used when a chat call sets none (defaults to 4096). */
  maxTokens?: number
  /**
   * Override the API base URL, including the `/v1` version segment (defaults
   * to `process.env.MISTRAL_BASE_URL`, then `MISTRAL_DEFAULT_BASE_URL`).
   */
  baseUrl?: string
  /**
   * Optional canonical-id → upstream-id map (e.g. mapping a catalog id onto a
   * Mistral partner model id on regional endpoints). Unmapped ids pass through.
   */
  modelMap?: Record<string, string>
  /** Called on each rate-limited/overloaded upstream response, before any retry sleep. */
  onRateLimit?: AiRateLimitCallback
}

/** Environment variables read by this provider. */
export interface ProcessEnv {
  /** Mistral API key (required unless `config.apiKey` is passed). */
  MISTRAL_API_KEY: string
  /** Default model id. Defaults to `mistral-large-4`. */
  MISTRAL_MODEL?: string
  /** Base URL override (for a proxy or gateway). Defaults to `https://api.mistral.ai/v1`. */
  MISTRAL_BASE_URL?: string
}

/**
 * The explanation Mistral sent with a rejected request, reduced to the fields
 * this bond reads. Validation failures (HTTP 422) arrive as a list of issues;
 * `message` joins them as `<field path>: <problem>` and never includes the
 * rejected input value.
 */
export interface MistralErrorBody {
  /** Human-readable explanation, at most 500 characters. */
  message?: string
  /** Mistral's error class, e.g. `invalid_request_error`. */
  type?: string
  /** Mistral's error code, e.g. `'3051'`. */
  code?: string
}

/** What a model can do, as Mistral's model list reports it. */
export interface MistralModelCapabilities {
  /** Accepts chat completion requests — the models `chat()` can use. */
  chat: boolean
  /** Can call tools (function calling). */
  functionCalling: boolean
  /** Accepts image input. */
  vision: boolean
  /** Produces reasoning (`thinking` events). */
  reasoning: boolean
  /** Accepts audio input. */
  audio: boolean
}

/** One entry of Mistral's model list, as `listModels()` returns it. */
export interface MistralModel {
  /** Model id to pass as `ChatParams.model`. */
  id: string
  /** Display name, when Mistral reports one. */
  name?: string
  /** Short description, when Mistral reports one. */
  description?: string
  /** Owner of the model (`mistralai` for Mistral's own models). */
  ownedBy?: string
  /** `base` for Mistral's models, `fine-tuned` for the account's own. */
  type?: string
  /** Context window in tokens (prompt plus output). */
  maxContextLength?: number
  /** Other ids that select this same model (e.g. `mistral-large-latest`). */
  aliases: string[]
  /** What the model can do. */
  capabilities: MistralModelCapabilities
  /** ISO date-time after which Mistral stops serving the model, when it is deprecated. */
  deprecation?: string
  /** Model Mistral recommends in place of a deprecated one. */
  deprecationReplacementModel?: string
  /** Sampling temperature Mistral uses for the model when a request sets none. */
  defaultTemperature?: number
}

/** A JSON Schema the model's reply must follow, for `jsonResponseFormat()`. */
export interface MistralJsonSchema {
  /** Name of the schema (letters, digits, `_` and `-`). */
  name: string
  /** The JSON Schema itself. Strict mode needs `additionalProperties: false` on every object. */
  schema: Record<string, unknown>
  /** What the schema describes, shown to the model. */
  description?: string
  /** Whether Mistral enforces the schema exactly. Defaults to `true`. */
  strict?: boolean
}

/** Mistral's `response_format` request field. */
export interface MistralResponseFormat {
  /** `json_object` for any valid JSON, `json_schema` for JSON that follows a schema. */
  type: 'text' | 'json_object' | 'json_schema'
  /** The schema to follow, for `json_schema`. */
  json_schema?: {
    /** Name of the schema. */
    name: string
    /** The JSON Schema itself. */
    schema: Record<string, unknown>
    /** Whether Mistral enforces the schema exactly. */
    strict: boolean
    /** What the schema describes. */
    description?: string
  }
}
