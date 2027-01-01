/**
 * Alibaba Qwen implementation of AIProvider.
 *
 * Two request paths on Alibaba Model Studio's OpenAI-compatible surface:
 * `/v1/chat/completions` for every ordinary request, and `/v1/responses` (see
 * `responses.ts`) when the request carries server tools (`params.serverTools`,
 * e.g. `{ type: 'web_search', name: 'web_search' }`) — those are only served
 * there, and only on Alibaba's official hosts (see `useResponsesApi`); on any
 * other base URL the server tools are dropped with a warning and the request
 * stays on chat/completions.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import type {
  AIProvider,
  AiRateLimitCallback,
  AITool,
  ChatEvent,
  ChatMessage,
  ChatParams,
  ContentBlock,
  ProviderResponseMeta,
  ServerTool,
} from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'

const logger = getLogger()

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import {
  buildResponsesBody,
  parseResponsesNonStreaming,
  parseResponsesStream,
} from './responses.js'
import type { AlibabaConfig } from './types.js'

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface AlibabaCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable token usage counters shared across SSE line-processing calls. */
interface AlibabaStreamState {
  inputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheReadTokens: number
  /** Tokens this request WROTE to the explicit cache (see `cacheWriteTokens`). */
  cacheWriteTokens: number
}

/**
 * Token counters the endpoint reports inside `usage.prompt_tokens_details` on
 * Chat Completions. `prompt_tokens` INCLUDES every one of them.
 */
interface PromptTokensDetails {
  cached_tokens?: number
  /** Tokens written to the explicit cache (the field Alibaba's docs name). */
  cache_creation_input_tokens?: number
  /**
   * The same count under the Responses API's field name, which Chat Completions
   * reports alongside it.
   */
  cache_write_tokens?: number
}

/**
 * How many input tokens this request wrote to Alibaba's EXPLICIT cache, so they
 * can be metered at the catalog's cache-write price instead of vanishing.
 *
 * A request with the system-block `cache_control` marker lands in explicit
 * cache mode: the first request that carries a prefix pays to create the cache
 * entry (the 5-minute write, about 125% of the input price on current Qwen
 * models), later ones read it. Verified live against dashscope-us on
 * 2026-12-07 (qwen4-max, qwen3.8-max, qwen3.8-flash, qwen3.7-max): a 6,044-
 * token prompt reported `cached_tokens: 0, cache_creation_input_tokens: 6025,
 * cache_write_tokens: 6025`, and the repeat reported `cached_tokens: 6025`.
 * `prompt_tokens` counted the written tokens too, so leaving them inside
 * `inputTokens` billed the write at plain input and never reported it; dropping
 * them without reporting them (the Responses path did) billed it at nothing.
 *
 * `cache_creation_input_tokens` is the field the vendor documents for created
 * tokens; `cache_write_tokens` is read only when it is absent. A request that
 * wrote nothing, or that ran on the implicit cache, reports neither and gets 0.
 *
 * @param details - The response's `usage.prompt_tokens_details`.
 * @returns The created-token count, never negative.
 */
function cacheWriteTokens(details: PromptTokensDetails | undefined): number {
  const created = details?.cache_creation_input_tokens
  if (typeof created === 'number') return Math.max(0, created)
  const written = details?.cache_write_tokens
  return typeof written === 'number' ? Math.max(0, written) : 0
}

/** Alibaba's distinct exhausted-budget error on HTTP 429; TPS/TPM throttling codes remain retryable. */
const QUOTA_EXHAUSTED_CODE = 'BudgetLimitExceeded'

/**
 * Alibaba Model Studio's own API hosts — the only ones assumed to serve the
 * Responses API. Documented on https://help.aliyun.com/en/model-studio/base-url
 * (legacy shared domains, one per region) and
 * https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-responses
 * (workspace-dedicated `{WorkspaceId}.{region}.maas.aliyuncs.com` domains,
 * every region). Any other base URL is an OpenAI-compatible re-host that only
 * implements chat/completions.
 */
const OFFICIAL_MODEL_STUDIO_HOSTS = new Set([
  'dashscope.aliyuncs.com', // China (Beijing)
  'cn-hongkong.dashscope.aliyuncs.com', // China (Hong Kong)
  'dashscope-intl.aliyuncs.com', // Singapore (international)
  'dashscope-us.aliyuncs.com', // US (Virginia) — this bond's default
])

/** The URL's normalized hostname, without a port or a trailing DNS root dot. */
function normalizedHostname(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).hostname.replace(/\.$/, '')
  } catch (_error) {
    return undefined
  }
}

/** Whether a base URL addresses Alibaba Model Studio itself, not a compatible re-host. */
function isOfficialModelStudioHost(baseUrl: string): boolean {
  const hostname = normalizedHostname(baseUrl)
  return (
    hostname !== undefined &&
    (OFFICIAL_MODEL_STUDIO_HOSTS.has(hostname) || hostname.endsWith('.maas.aliyuncs.com'))
  )
}

/**
 * Decide the transport for one request: `{baseUrl}/v1/responses` (see
 * `responses.ts`) when the request carries server tools AND the base URL is
 * one of Alibaba's official Model Studio hosts, chat/completions otherwise.
 *
 * Why server tools force the Responses API: on current Qwen models
 * (Qwen4 / Qwen3.8) chat-completions search is "Not supported"
 * (https://www.alibabacloud.com/help/en/model-studio/web-search) — the vendor
 * documents the Responses built-in `web_search` tool as the supported path —
 * and the `{type:'web_search'}` marker forwarded into the chat-completions
 * `tools` array is rejected outright with 400 "'function' is a required
 * property, expected an object - 'tools.0'" (verified live 2026-12-06), so no
 * search ever happens there.
 *
 * On any other base URL the server tools are DROPPED with a warning: a
 * re-host's chat/completions endpoint takes only `function`-typed tools, so
 * forwarding the marker can only produce that 400 — dropping it (and telling
 * the operator once per request) keeps the rest of the request working, the
 * same rule the OpenAI bond applies to `serverTools` on custom hosts.
 *
 * @param baseUrl - The configured base URL.
 * @param serverTools - The request's server tools.
 * @returns The transport to use.
 */
function useResponsesApi(baseUrl: string, serverTools: ServerTool[]): boolean {
  return serverTools.length > 0 && isOfficialModelStudioHost(baseUrl)
}

/**
 * Read the upstream's explanation from a rejected response body: its error
 * `type` (or `code`) and `message`, the message bounded to 500 characters.
 *
 * @param text - The rejected response's body text.
 * @returns The upstream error, or `undefined` when the body carried neither field.
 */
function parseUpstreamError(text: string): { type?: string; message?: string } | undefined {
  let error: { type?: unknown; code?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(text) as { error?: typeof error } | null)?.error
  } catch (_error) {
    // Not JSON (a proxy's error page, plain text): a short body is the message itself.
    const trimmed = text.trim()
    return trimmed && trimmed.length <= 500 ? { message: trimmed } : undefined
  }
  const type =
    typeof error?.type === 'string'
      ? error.type
      : typeof error?.code === 'string'
        ? error.code
        : undefined
  const message = typeof error?.message === 'string' ? error.message.slice(0, 500) : undefined
  if (!type && !message) return undefined
  return { ...(type ? { type } : {}), ...(message ? { message } : {}) }
}

/** Format a rejected-body read failure for bounded server-side diagnostics. */
function formatBodyReadError(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error'
  const message = error instanceof Error ? error.message : String(error)
  return `${name}: ${message}`.slice(0, 500)
}

// DashScope's native reasoning control is `enable_thinking` + `thinking_budget`
// (a token cap) — there is no `reasoning_effort` param on Alibaba's
// compatible-mode endpoint, so the abstract budget maps directly.

/**
 * Alibaba Qwen AI provider that implements the `AIProvider` interface
 * using DashScope's OpenAI-compatible Chat Completions API with support
 * for streaming, tool use, and reasoning.
 */
class AlibabaAIProvider implements AIProvider {
  readonly name = 'alibaba'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private completionsPath: string
  private modelMap: Record<string, string>
  private onRateLimit?: AiRateLimitCallback

  constructor(config: AlibabaConfig = {}) {
    this.apiKey =
      config.apiKey ?? process.env.DASHSCOPE_API_KEY ?? process.env.ALIBABA_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'qwen4-max'
    this.maxTokens = config.maxTokens ?? 4096
    this.onRateLimit = config.onRateLimit
    this.baseUrl =
      config.baseUrl ??
      process.env.DASHSCOPE_BASE_URL ??
      'https://dashscope-us.aliyuncs.com/compatible-mode'
    this.completionsPath =
      config.completionsPath ?? process.env.DASHSCOPE_COMPLETIONS_PATH ?? '/v1/chat/completions'
    this.modelMap = config.modelMap ?? {}

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time.
    if (!this.apiKey) {
      throw new Error(
        'DASHSCOPE_API_KEY (or ALIBABA_API_KEY) is not set. Add it to your environment to use the Alibaba Qwen AI provider.',
      )
    }
  }

  /**
   * Sends a chat request and yields streamed events (text chunks, tool use, done/error).
   *
   * @param params - Chat parameters including messages, model, system prompt, and tools.
   * @yields {ChatEvent} Chat events including text chunks, tool use requests, done signals, and errors.
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    const canonicalModel = params.model ?? this.defaultModel
    const model = this.modelMap[canonicalModel] ?? canonicalModel
    const maxTokens = params.maxTokens ?? this.maxTokens
    const serverTools = params.serverTools ?? []
    const isResponses = useResponsesApi(this.baseUrl, serverTools)
    if (serverTools.length > 0 && !isResponses) {
      // The same rule the OpenAI bond applies on custom hosts: keep the
      // request on chat/completions, drop what that endpoint cannot serve,
      // and say so once per request. See useResponsesApi for the why.
      logger.warn('Alibaba server tools dropped: this base URL only serves chat/completions', {
        host: normalizedHostname(this.baseUrl),
        types: serverTools.map((st) => st.type),
      })
    }

    const messages = this.formatMessages(params.messages, params.system, params.cacheControl)

    let body: Record<string, unknown>
    if (isResponses) {
      // Server tools are only served on `/v1/responses` (see useResponsesApi).
      body = buildResponsesBody(params, model, maxTokens, params.stream !== false)
    } else {
      // Chat Completions. Server tools are NEVER forwarded here: the marker
      // (`{type:'web_search'}`) is not a function tool and the endpoint
      // rejects it with 400 — on a non-official host they were dropped above.
      body = {
        // BYO / provider-native tunables (top_p, frequency_penalty, …). Spread
        // FIRST so the structural fields below always win and cannot be broken.
        ...(params.extraBody ?? {}),
        // Abuse attribution (see ChatParams.endUserId): OpenAI-compatible APIs
        // scope enforcement by `user`, so an abusive tenant can be actioned
        // individually instead of the org key that serves everyone. The value is
        // the caller's opaque hash — never derived or logged here.
        ...(params.endUserId ? { user: params.endUserId } : {}),
        model,
        max_completion_tokens: maxTokens,
        messages,
        stream: params.stream !== false,
        ...(params.stream !== false ? { stream_options: { include_usage: true } } : {}),
      }

      // Tools: function tools only (executed by the caller).
      const functions = params.tools?.length ? this.formatTools(params.tools) : []
      if (functions.length > 0) {
        body.tools = functions
        // Honor forced tool choice (discovery mode relies on it — an unenforced
        // 'required' lets the model narrate the call as text instead of emitting
        // tool_use). OpenAI-compatible forms; 'auto' is the API default → omit.
        // DashScope rejects a forced tool_choice IN THINKING MODE ("<400>
        // InternalError.Algo.InvalidParameter: The tool_choice parameter does
        // not support being set to required or object in thinking mode",
        // verified live 2026-08-28) — and hybrid qwen models default thinking ON
        // when no thinking param rides along. Forced-tool turns are non-thinking
        // by design (see molecule-dev request-shape.ts), so explicitly disable
        // thinking whenever we force a tool. `enable_thinking: false` is only
        // sent here alongside a forced choice; hybrid models accept it, and
        // non-thinking models (qwen3-coder-*) ignore it.
        const forced =
          params.toolChoice === 'required' ||
          (typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool')
        if (forced && !params.thinking) {
          // Native DashScope rejects forced tool_choice in thinking mode and
          // honors top-level `enable_thinking: false` (verified live
          // 2026-12-18 across qwen4-35b-a3b, qwen4-max, qwen3.8-max,
          // qwen3.8-flash). Do NOT also send `chat_template_kwargs: {
          // enable_thinking: false }`: on DeepInfra US, self-hosted
          // Qwen/Qwen4-35B-A3B applies `chat_template_kwargs` to its Jinja
          // template and breaks its guided-decoding tool parser under forced
          // `tool_choice` (dropping optional fields like `packages`/`slug`
          // and leaking raw tool XML tokens into `content`), while DeepInfra's
          // Qwen3.7/3.8/4-Max and Qwen3-Coder all accept top-level
          // `enable_thinking: false` cleanly (verified live 2026-12-18).
          body.enable_thinking = false
        }
        if (params.toolChoice === 'required') {
          body.tool_choice = 'required'
        } else if (typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool') {
          body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
        }
      }

      if (params.thinking) {
        // Hybrid-thinking models (qwen3.7 series): enable thinking with a token
        // cap scaled by the effort level. Non-thinking models (qwen3-coder-*)
        // never receive a thinking param (their catalog entries are
        // thinkingConfigurable: false, so callers don't set params.thinking).
        body.enable_thinking = true
        body.thinking_budget = params.thinking.budgetTokens
      } else if (params.temperature !== undefined) {
        body.temperature = params.temperature
      }
    }

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `user`, which is the stable per-account abuse-attribution value.
    const requestId = params.requestId ?? randomUUID()
    const path = isResponses ? '/v1/responses' : this.completionsPath
    const call: AlibabaCallContext = {
      meta: { requestId, endpoint: `${this.baseUrl}${path}` },
      endUserId: params.endUserId,
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      'X-Mol-Request-Id': requestId,
    }

    const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
    const signal = params.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)

    // Retry with exponential backoff for rate limits (429) and overloaded (503)
    const MAX_RETRIES = 3
    let response: Response | null = null
    // The rejected body already read by the retry loop, when this attempt ended
    // on a 429/503: a body reads only once, so the error path below must
    // reuse it instead of calling `text()` a second time (which throws).
    let rejectedBody: string | undefined
    // The bounded name/message when that single body read was interrupted.
    let rejectedBodyReadError: string | undefined
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      rejectedBody = undefined
      rejectedBodyReadError = undefined
      try {
        response = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        })
      } catch (error) {
        // The CALLER's own abort is theirs to see — the same exception the
        // mid-stream path deliberately keeps. Everything else reaching here is
        // a transport failure BEFORE any response arrived: DNS, TLS, a
        // connection reset, or this bond's own 5-minute default timeout firing
        // while awaiting the headers (the identical provider-owned timeout the
        // mid-stream path answers with a sanitized event). A raw `TypeError:
        // fetch failed` / `TimeoutError` escaping this generator carries no
        // `errorKey`, so the caller's error classification never fires for that
        // whole phase — answer with the sanitized event every other failure of
        // this method yields.
        if (params.signal?.aborted) throw error
        logger.error('Alibaba request failed before a response arrived', { error })
        yield {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        }
        return
      }

      if (response.status === 429 || response.status === 503) {
        // Read the body once: an unread body pins its connection, and only the
        // body says what the upstream actually refused the request for.
        try {
          rejectedBody = await response.text()
        } catch (error) {
          // The CALLER's own abort still ends the request; the bond's own
          // deadline aborting mid-read is not a cancellation — any other read
          // failure only loses the reason, so the body counts as read and the
          // retry policy goes on (the same guard the moonshot bond applies).
          if (params.signal?.aborted) throw params.signal.reason
          // A native body is disturbed even when its pending read rejects.
          // Cache an empty detail before the deadline exit so the terminal
          // error path cannot call text() a second time.
          rejectedBody = ''
          rejectedBodyReadError = formatBodyReadError(error)
          if (signal.aborted) break
          logger.warn('Alibaba rejected response body could not be read', { error })
        }
        const upstreamError = parseUpstreamError(rejectedBody)
        // https://help.aliyun.com/zh/model-studio/error-code documents this
        // code on 429 only: calls fail until the budget is increased or reset.
        const quotaExhausted =
          response.status === 429 && upstreamError?.type === QUOTA_EXHAUSTED_CODE
        const willRetry = !quotaExhausted && attempt < MAX_RETRIES
        // Retry-After is equally-valid as delta-seconds or an HTTP-date;
        // parseInt on the date form yields NaN, degrading the backoff to a
        // ~0ms retry against an already rate-limiting API. Guard it.
        const retryAfter = response.headers.get('retry-after')
        const parsedRetryAfterSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN
        const hasRetryAfter =
          Number.isFinite(parsedRetryAfterSeconds) && parsedRetryAfterSeconds >= 0
        // Additive jitter (<500ms): concurrent callers rejected together must
        // not sleep identical delays and re-arrive as the same burst.
        const delayMs = willRetry
          ? (hasRetryAfter
              ? Math.min(parsedRetryAfterSeconds * 1000, 60_000)
              : Math.min(1000 * 2 ** attempt, 30_000)) + Math.floor(Math.random() * 500)
          : 0
        try {
          this.onRateLimit?.({
            provider: this.name,
            model,
            status: response.status,
            attempt: attempt + 1,
            willRetry,
            retryInMs: delayMs,
            ...(hasRetryAfter ? { retryAfterSeconds: parsedRetryAfterSeconds } : {}),
            ...(upstreamError ? { upstreamError } : {}),
          })
        } catch (error) {
          // Host-app telemetry; its failure must never break the request.
          logger.warn('onRateLimit callback threw', { error })
        }
        if (willRetry) {
          logger.warn('Alibaba DashScope API rate limited, retrying', {
            status: response.status,
            attempt: attempt + 1,
            delayMs,
            ...(upstreamError ? { upstreamError } : {}),
          })
          await new Promise<void>((resolve) => {
            // A signal that aborted BEFORE this wait began never fires another
            // `abort` event — the DOM dispatches it once — so a listener
            // registered now would never run and the caller would sit out the
            // whole backoff (up to the 60 s Retry-After cap) before the
            // `signal.aborted` check below notices.
            if (signal.aborted) {
              resolve()
              return
            }
            const timer = setTimeout(() => {
              // The window elapsed normally: drop the abort listener. `{ once:
              // true }` only removes it when abort FIRES, so a caller signal
              // that outlives the request (one controller reused across turns
              // — the shape `params.signal` invites) would otherwise
              // accumulate a dead listener per rate-limited retry, all of them
              // firing on the signal's eventual abort.
              signal.removeEventListener('abort', onAbort)
              resolve()
            }, delayMs)
            const onAbort = (): void => {
              clearTimeout(timer)
              resolve()
            }
            // If aborted while waiting, resolve immediately
            signal.addEventListener('abort', onAbort, { once: true })
          })
          // The CALLER's own abort ends the retry and stays the caller's to
          // see, exactly as it is in this method's other two phases (the
          // pre-response catch rethrows it, and so does the mid-stream path).
          // Fall through to the error path below instead and a CANCELLED
          // request is answered with the DISCARDED response's message — "AI
          // rate limit exceeded. Please try again shortly." — so a user who
          // pressed Stop saw a rate-limit error and the caller's abort/retry
          // handling never fired. Only the caller's signal is rethrown: this
          // bond's own 5-minute default timeout is a deadline, not a
          // cancellation, and keeps answering with the error event.
          if (params.signal?.aborted) throw params.signal.reason
          if (signal.aborted) break
          continue
        }
      }
      break
    }

    if (!response!.ok) {
      // A 429/503 body was already read by the retry loop; a body reads only once.
      const errorBody = rejectedBody ?? (await response!.text())
      let detail = `HTTP ${response!.status}`
      try {
        const parsed = JSON.parse(errorBody) as { error?: { message?: string } }
        if (parsed.error?.message) detail = parsed.error.message
      } catch (_error) {
        // JSON.parse failed — use raw text as detail if it is short enough to be readable
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      if (rejectedBodyReadError) {
        detail = `${detail}; response body read failed: ${rejectedBodyReadError}`
      }
      logger.error('Alibaba DashScope API error', { status: response!.status, detail, errorBody })
      const clientMessage =
        response!.status === 429 && parseUpstreamError(errorBody)?.type === QUOTA_EXHAUSTED_CODE
          ? 'AI service is unavailable right now. Please try again later.'
          : response!.status === 429
            ? 'AI rate limit exceeded. Please try again shortly.'
            : response!.status === 401
              ? 'AI service configuration error.'
              : response!.status === 400 &&
                  /prompt is too long|too many tokens|token.*limit|context.*length|Range of input|InvalidParameter/i.test(
                    detail,
                  )
                ? 'Input too long for model context window.'
                : response!.status === 400 || response!.status === 404 || response!.status === 422
                  ? 'AI request was invalid — check the model and request parameters.'
                  : response!.status === 503
                    ? 'AI service is temporarily overloaded. Please try again in a moment.'
                    : 'AI service error. Please try again.'
      yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
      return
    }

    if (params.stream === false) {
      // A 2xx body that is not JSON (a proxy/WAF interstitial, a captive
      // portal) must yield the error event like every other failure — a raw
      // SyntaxError thrown out of this generator carries no errorKey and
      // surfaces as a crash, not an API error the caller can classify.
      let data: Record<string, unknown>
      try {
        data = (await response!.json()) as Record<string, unknown>
      } catch (error) {
        logger.error('Alibaba API returned a non-JSON success body', {
          status: response!.status,
          error,
        })
        yield {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        }
        return
      }
      yield* isResponses
        ? parseResponsesNonStreaming(data, model, serverTools.length > 0)
        : this.parseNonStreamingResponse(data)
      return
    }

    // Whatever the transport exposes about this call — the handle a vendor
    // investigation needs.
    const traceId =
      response!.headers.get('x-request-id') ??
      response!.headers.get('request-id') ??
      response!.headers.get('x-ds-trace-id') ??
      undefined
    if (traceId) call.meta.traceId = traceId

    // A body that dies MID-STREAM (a connection reset, a proxy cut, the
    // transport's own timeout firing) rejects `reader.read()` and the raw
    // TypeError/DOMException would escape this generator — no `errorKey`, so
    // i18n and the caller's error classification never fire, and the consumer
    // sees a crash where every other failure of this method yields the
    // sanitized error event. The CALLER's own abort is the one exception: it
    // is the caller's act, and rethrowing its reason is what every abort-aware
    // consumer expects.
    try {
      yield* isResponses
        ? parseResponsesStream(
            response!,
            model,
            call.meta,
            params.endUserId,
            serverTools.length > 0,
          )
        : this.parseStreamingResponse(response!, call)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('Alibaba stream body died mid-response', { error })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
    }
  }

  /**
   * Converts internal `ChatMessage` objects to the OpenAI-compatible message format.
   * System prompt is prepended as a system role message; a `role: 'system'`
   * message inside `messages` is delivered in its place in the conversation.
   *
   * @param messages - The chat messages to format.
   * @param system - Optional system prompt to prepend.
   * @param cacheControl - Optional cache hint for the system prompt block.
   * @param cacheControl.type - Ephemeral cache policy label expected by DashScope.
   * @returns The formatted messages array for the DashScope API.
   */
  private formatMessages(
    messages: ChatMessage[],
    system?: string,
    cacheControl?: { type: string },
  ): Array<Record<string, unknown>> {
    const formatted: Array<Record<string, unknown>> = []

    if (system) {
      // Support prompt caching — wrap system in content block with cache_control
      if (cacheControl) {
        formatted.push({
          role: 'system',
          content: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        })
      } else {
        formatted.push({ role: 'system', content: system })
      }
    }

    for (const m of messages) {
      // A `role: 'system'` message in `messages` is delivered in place (after
      // the `system` parameter, when set) — never dropped or deduplicated.

      if (typeof m.content === 'string') {
        formatted.push({ role: m.role, content: m.content })
        continue
      }

      // Content blocks — convert to OpenAI format
      const blocks = m.content as ContentBlock[]
      const parts: Array<Record<string, unknown>> = []
      const toolCalls: Array<Record<string, unknown>> = []
      const toolResults: Array<Record<string, unknown>> = []

      for (const block of blocks) {
        switch (block.type) {
          case 'text':
            parts.push({ type: 'text', text: block.text })
            break
          case 'image':
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${block.mediaType};base64,${block.data}` },
            })
            break
          case 'tool_use':
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: { name: block.name, arguments: JSON.stringify(block.input) },
            })
            break
          case 'tool_result':
            toolResults.push({
              role: 'tool',
              tool_call_id: block.tool_use_id,
              content:
                typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
            })
            break
          default: {
            // document, audio, video — DashScope's chat endpoint takes none of
            // them natively. Drop the block SILENTLY and the model answers as
            // if the attachment never existed (the user's question "what does
            // this recording say" gets a confident hallucination); a visible
            // text placeholder in the message the model sees (the same wording
            // the Anthropic bond uses) keeps the turn honest.
            const mediaType = (block as { mediaType?: string }).mediaType ?? 'unknown'
            const kind = block.type.charAt(0).toUpperCase() + block.type.slice(1)
            parts.push({
              type: 'text',
              text: `[${kind} attachment (${mediaType}) — not supported by this provider]`,
            })
            break
          }
        }
      }

      if (toolResults.length > 0) {
        // Tool results are separate messages in OpenAI format
        for (const tr of toolResults) {
          formatted.push(tr)
        }
        // Non-tool parts of the SAME message (an image riding a tool result — the
        // screenshot tool) must not be dropped: Chat Completions accepts a user
        // message after the tool messages, so emit them instead of losing them.
        if (parts.length > 0) formatted.push({ role: m.role, content: parts })
      } else if (toolCalls.length > 0) {
        // Assistant message with tool calls
        formatted.push({
          role: 'assistant',
          content: parts.length > 0 ? parts : null,
          tool_calls: toolCalls,
        })
      } else {
        formatted.push({
          role: m.role,
          content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
        })
      }
    }

    return formatted
  }

  /**
   * Converts internal `AITool` definitions to the OpenAI function calling format.
   *
   * @param tools - The AI tool definitions to format.
   * @returns The formatted tools array for the DashScope API.
   */
  private formatTools(tools: AITool[]): Array<Record<string, unknown>> {
    return tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
  }

  /**
   * Parses a non-streaming OpenAI-compatible response into `ChatEvent` objects.
   *
   * @param data - The raw API response data to parse.
   * @yields {ChatEvent} Chat events parsed from the response.
   */
  private *parseNonStreamingResponse(data: Record<string, unknown>): Iterable<ChatEvent> {
    const choices = data.choices as Array<Record<string, unknown>> | undefined
    if (choices?.length) {
      const message = choices[0].message as Record<string, unknown>
      if (message) {
        // Reasoning/thinking content
        if (message.reasoning_content && typeof message.reasoning_content === 'string') {
          yield { type: 'thinking', content: message.reasoning_content }
        }

        if (message.content && typeof message.content === 'string') {
          yield { type: 'text', content: message.content }
        }

        const toolCalls = message.tool_calls as Array<Record<string, unknown>> | undefined
        if (toolCalls) {
          for (const tc of toolCalls) {
            const fn = tc.function as Record<string, unknown>
            let input: unknown = {}
            try {
              input = JSON.parse(fn.arguments as string)
            } catch (_error) {
              // Malformed JSON arguments from the API — fall back to empty object so the
              // tool call is still forwarded and the executor can handle the bad input.
            }
            yield {
              type: 'tool_use',
              id: tc.id as string,
              name: fn.name as string,
              input,
            }
          }
        }
      }
    }

    const usage = data.usage as
      | {
          prompt_tokens?: number
          completion_tokens?: number
          completion_tokens_details?: { reasoning_tokens?: number | null } | null
          prompt_tokens_details?: PromptTokensDetails
        }
      | undefined
    // prompt_tokens INCLUDES the cached and the cache-written tokens on
    // OpenAI-compatible APIs — report each portion separately
    // (cacheReadPricePerMTok, cacheWritePricePerMTok) and only the fresh
    // remainder as inputTokens, matching the other bonds' semantics.
    const reasoning = usage?.completion_tokens_details?.reasoning_tokens
    const cachedTokens = usage?.prompt_tokens_details?.cached_tokens ?? 0
    const writtenTokens = cacheWriteTokens(usage?.prompt_tokens_details)
    yield {
      type: 'done',
      usage: {
        inputTokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cachedTokens - writtenTokens),
        outputTokens: usage?.completion_tokens ?? 0,
        ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
        ...(cachedTokens ? { cacheReadInputTokens: cachedTokens } : {}),
        ...(writtenTokens ? { cacheCreationInputTokens: writtenTokens } : {}),
      },
    }
  }

  /**
   * Parses a streaming SSE response from the DashScope API (OpenAI-compatible format),
   * yielding `ChatEvent` objects as they arrive.
   *
   * @param response - The fetch Response with an SSE body stream.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: AlibabaCallContext,
  ): AsyncIterable<ChatEvent> {
    const reader = response.body?.getReader()
    if (!reader) {
      yield {
        type: 'error',
        message: t('ai.error.noResponseBody'),
        errorKey: 'ai.error.noResponseBody',
      }
      return
    }

    const decoder = new TextDecoder()
    let buffer = ''
    const state: AlibabaStreamState = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }

    // Track pending tool calls (accumulated across deltas). `started` guards
    // the one-shot tool_use_start emission once the id + name are first known.
    const pendingTools: Map<number, { id: string; name: string; args: string; started: boolean }> =
      new Map()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        let yieldedContent = false
        for (const event of this.processSSELines(lines, pendingTools, state, call)) {
          yieldedContent = true
          yield event
          // A mid-stream error (rate-limit/overload during high load, sent as a
          // `data: {"error": {...}}` chunk) means the turn was truncated. Stop
          // here and do NOT fall through to the trailing `done`, which would
          // report the truncated turn as a successful completion and skip the
          // consumer's overload/retry recovery.
          if (event.type === 'error') return
        }

        // Signal liveness when the API sends data but no content events were produced
        // (e.g., during extended reasoning with empty chunks or keepalive comments).
        // This resets the consumer's stream timeout without forwarding to the client.
        if (!yieldedContent) {
          yield { type: 'keep_alive' }
        }
      }

      // Flush any remaining data in the buffer after EOF
      if (buffer.trim()) {
        for (const event of this.processSSELines(buffer.split('\n'), pendingTools, state, call)) {
          yield event
          if (event.type === 'error') return
        }
      }

      // Emit any tool calls still pending after stream ends (safety net for missing finish_reason)
      if (pendingTools.size > 0) {
        for (const [, pending] of pendingTools) {
          let input: unknown = {}
          try {
            input = JSON.parse(pending.args)
          } catch (_error) {
            // Malformed JSON arguments accumulated from stream deltas — fall back to empty
            // object so the tool call is still emitted and the executor can handle it.
          }
          yield { type: 'tool_use', id: pending.id, name: pending.name, input }
        }
        pendingTools.clear()
      }
    } finally {
      // Cancel the body whenever this generator stops before the stream is
      // exhausted — a mid-stream SSE `error` event (overload/rate-limit) or a
      // consumer that stops iterating. A live-but-unread body holds its
      // connection out of the pool until GC reclaims it — the same release the
      // retry loop applies to rejected bodies it reads. Cancel is a no-op on
      // an exhausted stream, and best-effort overall: a body already
      // destroyed by a caller abort or a connection reset must not turn
      // cleanup into a secondary failure.
      try {
        await reader.cancel()
      } catch (_error) {
        // Best-effort release only — the body may already be destroyed, or the
        // transport may not expose cancel; the lock release below still runs.
      }
      reader.releaseLock()
    }

    // See the non-streaming path: cached and cache-written tokens are reported
    // separately and subtracted from inputTokens (prompt_tokens includes them).
    yield {
      type: 'done',
      usage: {
        inputTokens: Math.max(
          0,
          state.inputTokens - state.cacheReadTokens - state.cacheWriteTokens,
        ),
        outputTokens: state.outputTokens,
        ...(state.reasoningOutputTokens !== undefined
          ? { reasoningOutputTokens: state.reasoningOutputTokens }
          : {}),
        ...(state.cacheReadTokens ? { cacheReadInputTokens: state.cacheReadTokens } : {}),
        ...(state.cacheWriteTokens ? { cacheCreationInputTokens: state.cacheWriteTokens } : {}),
      },
      provider: call.meta,
    }
  }

  /**
   * Processes an array of SSE lines from the DashScope streaming response, yielding
   * ChatEvent objects for text, thinking, tool use, and tool completion.
   *
   * @param lines - Raw SSE lines to process.
   * @param pendingTools - Mutable map tracking tool call deltas accumulated across chunks.
   * @param state - Mutable token usage counters.
   * @yields {ChatEvent} Chat events extracted from the SSE lines.
   */
  private *processSSELines(
    lines: string[],
    pendingTools: Map<number, { id: string; name: string; args: string; started: boolean }>,
    state: AlibabaStreamState,
    call: AlibabaCallContext,
  ): Iterable<ChatEvent> {
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const json = line.slice(6).trim()
      if (json === '[DONE]') continue

      try {
        const event = JSON.parse(json) as Record<string, unknown>

        // The reply's own identity, recorded for the caller (see
        // ProviderResponseMeta), and the request's identity verified against
        // whatever the host echoes back. A reply carrying somebody else's
        // identity is not ours to stream on — 2026-10-16 a conversation was
        // handed a complete foreign completion and nothing could tell.
        if (typeof event.id === 'string') call.meta.responseId = event.id
        if (typeof event.model === 'string') call.meta.model = event.model
        const echoedUser = typeof event.user === 'string' ? event.user : undefined
        const echoedRequest =
          typeof event.request_id === 'string'
            ? event.request_id
            : typeof event.requestId === 'string'
              ? event.requestId
              : undefined
        const wrongUser =
          echoedUser !== undefined && call.endUserId !== undefined && echoedUser !== call.endUserId
        const wrongRequest = echoedRequest !== undefined && echoedRequest !== call.meta.requestId
        if (wrongUser || wrongRequest) {
          logger.error('Provider echoed a different identity — this reply is not ours', {
            requestId: call.meta.requestId,
            echoedUser: wrongUser ? echoedUser : undefined,
            echoedRequestId: wrongRequest ? echoedRequest : undefined,
            responseId: call.meta.responseId,
            traceId: call.meta.traceId,
          })
          yield { type: 'error', message: t('ai.error.apiError'), errorKey: 'ai.error.apiError' }
          return
        }

        // A mid-stream error arrives as a `data: {"error": {...}}` chunk (no
        // `choices`) — most importantly rate-limit/overload during high load.
        // Without this it matches no branch below and is silently dropped, so the
        // stream falls through to a misleading `done` and the truncated turn reads
        // as a successful completion. Surface it as a real error event (also
        // satisfies the no-silent-swallow rule).
        const streamError = event.error as
          { message?: string; type?: string; code?: string } | undefined
        if (streamError) {
          const detail = `${streamError.code ?? streamError.type ?? ''} ${streamError.message ?? ''}`
          logger.error('Alibaba DashScope streaming error event', {
            type: streamError.type,
            code: streamError.code,
            message: streamError.message,
          })
          const clientMessage = /overload|capacity|503|529/i.test(detail)
            ? 'AI service is temporarily overloaded. Please try again in a moment.'
            : /rate.?limit|429|quota/i.test(detail)
              ? 'AI rate limit exceeded. Please try again shortly.'
              : 'AI service error. Please try again.'
          yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
          continue
        }

        // Usage info (may appear in the final chunk)
        const usage = event.usage as
          | {
              prompt_tokens?: number
              completion_tokens?: number
              completion_tokens_details?: { reasoning_tokens?: number | null } | null
              prompt_tokens_details?: PromptTokensDetails
            }
          | undefined
        if (usage) {
          const reasoning = usage.completion_tokens_details?.reasoning_tokens
          if (typeof reasoning === 'number') state.reasoningOutputTokens = reasoning
          if (usage.prompt_tokens) state.inputTokens = usage.prompt_tokens
          if (usage.completion_tokens) state.outputTokens = usage.completion_tokens
          if (usage.prompt_tokens_details?.cached_tokens)
            state.cacheReadTokens = usage.prompt_tokens_details.cached_tokens
          const written = cacheWriteTokens(usage.prompt_tokens_details)
          if (written) state.cacheWriteTokens = written
        }

        const choices = event.choices as Array<Record<string, unknown>> | undefined
        if (!choices?.length) continue

        const choice = choices[0]
        const delta = choice.delta as Record<string, unknown> | undefined
        if (!delta) continue

        // Reasoning/thinking content
        if (delta.reasoning_content && typeof delta.reasoning_content === 'string') {
          yield { type: 'thinking', content: delta.reasoning_content }
        }

        // Text content
        if (delta.content && typeof delta.content === 'string') {
          yield { type: 'text', content: delta.content }
        }

        // Tool calls (accumulated across deltas)
        const toolCalls = delta.tool_calls as Array<Record<string, unknown>> | undefined
        if (toolCalls) {
          for (const tc of toolCalls) {
            const idx = tc.index as number
            const fn = tc.function as Record<string, unknown> | undefined

            if (!pendingTools.has(idx)) {
              pendingTools.set(idx, {
                id: (tc.id as string) ?? '',
                name: fn?.name ? (fn.name as string) : '',
                args: '',
                started: false,
              })
            }

            const pending = pendingTools.get(idx)!
            if (tc.id) pending.id = tc.id as string
            if (fn?.name) pending.name = fn.name as string
            // Surface the tool start once id + name are known, before the
            // arguments finish streaming, so the client shows activity
            // immediately (the same progress the xAI bond reports).
            if (!pending.started && pending.id && pending.name) {
              pending.started = true
              yield { type: 'tool_use_start', id: pending.id, name: pending.name }
            }
            if (fn?.arguments) {
              const chunk = fn.arguments as string
              pending.args += chunk
              // Emit the chunk's char count as real progress (re-arms the
              // consumer's stream timeout and drives the live token counter)
              // instead of letting it fall through to a silent keep_alive —
              // the root cause of the dead loading indicator while a large
              // tool input streams in. Just the count, not the content (the
              // consumer coalesces these and only needs the magnitude).
              yield { type: 'tool_input_delta', id: pending.id, chars: chunk.length, text: chunk }
            }
          }
        }

        // finish_reason signals completion
        const finishReason = choice.finish_reason as string | null
        if (finishReason === 'tool_calls' || finishReason === 'stop') {
          // Emit any accumulated tool calls
          for (const [, pending] of pendingTools) {
            let input: unknown = {}
            try {
              input = JSON.parse(pending.args)
            } catch (_error) {
              // Malformed JSON arguments accumulated from stream deltas — fall back to empty
              // object so the tool call is still emitted and the executor can handle it.
            }
            yield {
              type: 'tool_use',
              id: pending.id,
              name: pending.name,
              input,
            }
          }
          pendingTools.clear()
        }
      } catch (error) {
        logger.debug('Skipping malformed SSE JSON line', { json, error })
      }
    }
  }
}

/**
 * Creates an Alibaba Qwen AI provider instance.
 *
 * @param config - Alibaba-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by DashScope's Chat Completions API, plus the
 *   Responses API for requests carrying server tools (see `responses.ts`).
 */
export function createProvider(config?: AlibabaConfig): AIProvider {
  return new AlibabaAIProvider(config)
}
