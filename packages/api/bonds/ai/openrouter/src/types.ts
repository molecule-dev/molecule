/**
 * OpenRouter AI provider configuration and wire types.
 *
 * @module
 */

import type { AiRateLimitCallback, TokenUsage } from '@molecule/api-ai'

/**
 * OpenRouter's provider-routing preferences — sent as the request body's
 * `provider` object. They choose which upstream providers may serve a model
 * and in what order. Field names are OpenRouter's own; unlisted fields pass
 * through unchanged.
 */
export interface OpenRouterProviderPreferences {
  /** Provider slugs to try first, in order (e.g. `['anthropic', 'openai']`). */
  order?: string[]
  /** Whether OpenRouter may use providers outside `order` when those fail. Defaults to `true`. */
  allow_fallbacks?: boolean
  /** Only use providers that support every parameter in the request. */
  require_parameters?: boolean
  /** `'deny'` keeps the request away from providers that may store or train on it. */
  data_collection?: 'allow' | 'deny'
  /** Only use providers with a zero-data-retention policy. */
  zdr?: boolean
  /** Only these provider slugs may serve the request. */
  only?: string[]
  /** These provider slugs may never serve the request. */
  ignore?: string[]
  /** Allowed weight quantizations (e.g. `['fp8', 'bf16']`). */
  quantizations?: string[]
  /** Rank providers by `'price'`, `'throughput'` or `'latency'` instead of OpenRouter's default balancing. */
  sort?: 'price' | 'throughput' | 'latency'
  /** The highest price (USD per million tokens, or per request/image) any provider may charge. */
  max_price?: { prompt?: number; completion?: number; request?: number; image?: number }
  /** Any other preference OpenRouter documents. */
  [key: string]: unknown
}

/**
 * What OpenRouter reported about one completed call: its token usage as the
 * core reports it, plus the cost OpenRouter billed for it.
 */
export interface OpenRouterUsageReport {
  /** The caller's `ChatParams.requestId` (or the bond's own mint). */
  requestId: string
  /** OpenRouter's generation id (`gen-…`), when the response carried one. */
  responseId?: string
  /** The model id OpenRouter says answered — may be a fallback model, not the requested one. */
  model?: string
  /** The upstream provider OpenRouter routed the request to (e.g. `'OpenAI'`), when reported. */
  upstreamProvider?: string
  /** Token usage, in the same shape the `done` event carries. */
  usage: TokenUsage
  /** What OpenRouter charged for the call, in credits (USD), when reported. */
  cost?: number
  /** Whether the call ran on your own provider key (BYOK) rather than OpenRouter's. */
  isByok?: boolean
  /** What the upstream provider charged, in USD, when OpenRouter reported it (BYOK calls). */
  upstreamInferenceCost?: number
}

/**
 * Callback invoked once per completed call with OpenRouter's usage and cost.
 * Must not throw (the provider guards it anyway); keep it fast — it runs on
 * the request path.
 */
export type OpenRouterUsageCallback = (report: OpenRouterUsageReport) => void

/** OpenRouter provider configuration. Everything left out is read from the environment on each request. */
export interface OpenRouterConfig {
  /** Override the API key (defaults to `process.env.OPENROUTER_API_KEY`). */
  apiKey?: string
  /** Override the API base URL (defaults to `process.env.OPENROUTER_BASE_URL`, then OpenRouter's). */
  baseUrl?: string
  /** Default model when callers don't specify one (defaults to `process.env.OPENROUTER_MODEL`, then `openrouter/auto`). */
  defaultModel?: string
  /** Default max output tokens (4096 when unset). */
  maxTokens?: number
  /** Default temperature when the request sets none. */
  temperature?: number
  /** Your app's URL, sent as `HTTP-Referer` (defaults to `process.env.OPENROUTER_SITE_URL`). */
  siteUrl?: string
  /** Your app's name, sent as `X-Title` (defaults to `process.env.OPENROUTER_APP_NAME`). */
  appName?: string
  /**
   * Models OpenRouter tries, in order, when the requested model fails (its
   * providers are down, rate-limited or refuse the prompt). Sent as the body's
   * `models` array, with the requested model first.
   */
  fallbackModels?: string[]
  /** Provider-routing preferences sent as the body's `provider` object. */
  providerPreferences?: OpenRouterProviderPreferences
  /** How many times a rate-limited (429) or unavailable (503) request is sent again. Defaults to 3. */
  maxRetries?: number
  /** Deadline in milliseconds for a request whose caller passed no signal. Defaults to 5 minutes. */
  timeoutMs?: number
  /** Called on each rate-limited/unavailable upstream response, before any retry sleep. */
  onRateLimit?: AiRateLimitCallback
  /** Called once per completed call with OpenRouter's usage and cost report. */
  onUsage?: OpenRouterUsageCallback
}

/** The `error` object of a rejected OpenRouter response. */
export interface OpenRouterErrorBody {
  /** OpenRouter's explanation. */
  message?: string
  /** OpenRouter's error code — usually the HTTP status as a number, sometimes a string from the upstream. */
  code?: string | number
  /** Extra detail: moderation `reasons`/`flagged_input`, or the upstream `provider_name` and `raw` error. */
  metadata?: Record<string, unknown>
}

/** One model as `listModels()` returns it, normalized from OpenRouter's `GET /models`. */
export interface OpenRouterModel {
  /** The model id to pass as `ChatParams.model` (e.g. `'openai/gpt-4o-mini'`). */
  id: string
  /** Human-readable name. */
  name: string
  /** OpenRouter's description, when present. */
  description?: string
  /** When OpenRouter added the model, in Unix seconds, when present. */
  created?: number
  /** Context window in tokens, when reported. */
  contextLength?: number
  /** The largest completion the top provider allows, in tokens, when reported. */
  maxCompletionTokens?: number
  /** Prices as OpenRouter reports them: USD per token (or per request/image), as decimal strings. */
  pricing: Record<string, string>
  /** Input modalities (e.g. `['text', 'image']`). */
  inputModalities: string[]
  /** Output modalities (e.g. `['text']`). */
  outputModalities: string[]
  /** Request parameters the model accepts (e.g. `'tools'`, `'reasoning'`, `'response_format'`). */
  supportedParameters: string[]
}

/** Options for `listModels()`. */
export interface ListModelsOptions {
  /** API key override; `OPENROUTER_API_KEY` is sent when set (the endpoint itself is public). */
  apiKey?: string
  /** Base URL override; `OPENROUTER_BASE_URL`, then OpenRouter's, is used when omitted. */
  baseUrl?: string
  /** Cancels the request. */
  signal?: AbortSignal
}

/** Environment variables read by this provider. */
export interface ProcessEnv {
  /** OpenRouter API key (required unless `config.apiKey` is passed). */
  OPENROUTER_API_KEY: string
  /** Default model id. Defaults to `openrouter/auto`. */
  OPENROUTER_MODEL?: string
  /** Your app's URL, sent as `HTTP-Referer` for attribution. */
  OPENROUTER_SITE_URL?: string
  /** Your app's name, sent as `X-Title` for attribution. */
  OPENROUTER_APP_NAME?: string
  /** Base URL override (for proxies / gateways). Defaults to `https://openrouter.ai/api/v1`. */
  OPENROUTER_BASE_URL?: string
}
