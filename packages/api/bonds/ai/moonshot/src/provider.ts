/**
 * Moonshot (Kimi) implementation of AIProvider.
 *
 * Two request paths: `/v1/chat/completions` (the OpenAI-compatible transport,
 * used for every request without server tools and on any custom base URL) and
 * `/v1/responses` (see `responses.ts`) — taken ONLY when a request carries
 * server tools such as web search on an official Moonshot host
 * (`api.moonshot.ai` / `api.moonshot.cn`).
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

import { acceptsEffort, isK3Model } from './effort.js'
import {
  buildResponsesBody,
  parseResponsesNonStreaming,
  parseResponsesStream,
} from './responses.js'
import type { MoonshotConfig } from './types.js'

/** The URL's normalized hostname, without a port or a trailing DNS root dot. */
function normalizedHostname(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).hostname.replace(/\.$/, '')
  } catch (_error) {
    return undefined
  }
}

/**
 * Moonshot's official API hosts — the only ones that serve the Responses API
 * and its server-side `web_search` tool. `api.moonshot.ai` is the
 * international host the bond defaults to; `api.moonshot.cn` is the China
 * host the vendor's CN platform documents for the same Responses shape
 * (https://platform.kimi.com/docs/api/responses).
 */
const MOONSHOT_API_HOSTS = new Set(['api.moonshot.ai', 'api.moonshot.cn'])

/** Whether a base URL addresses one of Moonshot's own API hosts. */
function isOfficialMoonshotHost(baseUrl: string): boolean {
  return MOONSHOT_API_HOSTS.has(normalizedHostname(baseUrl) ?? '')
}

/**
 * Decide whether THIS request takes the Responses transport
 * (`{baseUrl}/v1/responses`) instead of chat completions.
 *
 * The rule, in full: the Responses path is taken ONLY when the request
 * carries at least one server tool (`params.serverTools`) AND the base URL
 * is one of Moonshot's official hosts (`api.moonshot.ai` / `api.moonshot.cn`)
 * — server-side web search is a Moonshot-host capability and the Responses
 * API is where it is served (see `responses.ts`). Every other request — no
 * server tools, or a custom base URL (a re-host like DeepInfra, a proxy, a
 * gateway) — takes the existing chat-completions path unchanged. On a custom
 * host that arrived WITH server tools, the caller drops the server tools and
 * logs one `logger.warn` (the same rule the OpenAI bond applies on custom
 * hosts), because chat completions has no server tool support a re-host
 * honors: forwarding the markers would either 400 the request or silently
 * no-op it.
 *
 * @param baseUrl - The configured base URL.
 * @param serverTools - The request's server tools, when any.
 * @returns Whether the request goes to `/v1/responses`.
 */
function useResponsesPath(baseUrl: string, serverTools: ServerTool[] | undefined): boolean {
  return Boolean(serverTools?.length) && isOfficialMoonshotHost(baseUrl)
}

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface MoonshotCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable token usage counters shared across SSE line-processing calls. */
interface MoonshotStreamState {
  inputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheReadTokens: number
}

/**
 * A tool call being accumulated from streaming deltas. `started` guards the
 * one-shot `tool_use_start` emission once the id + name are first known.
 */
interface PendingToolCall {
  id: string
  name: string
  args: string
  started: boolean
}

/**
 * Map thinking budget tokens to reasoning_effort level (only 'low' or 'high' supported).
 *
 * @param budgetTokens - Requested thinking budget in tokens.
 * @returns Either `'high'` or `'low'` for the upstream effort hint.
 */
function budgetToEffort(budgetTokens: number): string {
  return budgetTokens >= 8_000 ? 'high' : 'low'
}

/**
 * Wait before replaying a rejected request without leaving a timer or abort
 * listener behind, resolving early when the signal aborts. WHICH abort ended
 * the wait is decided by the caller of this helper: the CALLER's own
 * cancellation is rethrown there, while this bond's own timeout is a deadline
 * that falls through to the sanitized error event — a raw TimeoutError must
 * never escape the generator.
 */
async function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  // A signal that aborted BEFORE this wait began never fires another `abort`
  // event — the DOM dispatches it once — so check up front instead of arming
  // a timer the abort can no longer cut short.
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      // The window elapsed normally: drop the abort listener. `{ once: true }`
      // only removes it when abort FIRES, so a caller signal that outlives the
      // request (one controller reused across turns — the shape `params.signal`
      // invites) would otherwise accumulate a dead listener per rate-limited
      // retry, all of them firing on the signal's eventual abort.
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Moonshot's error type for an account whose balance is exhausted; it is answered with HTTP 429. */
const QUOTA_EXHAUSTED_TYPE = 'exceeded_current_quota_error'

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

/**
 * Moonshot (Kimi) AI provider that implements the `AIProvider` interface
 * using Moonshot's OpenAI-compatible Chat Completions API with support
 * for streaming, tool use, and reasoning.
 */
class MoonshotAIProvider implements AIProvider {
  readonly name = 'moonshot'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private completionsPath: string
  private modelMap: Record<string, string>
  private onRateLimit?: AiRateLimitCallback
  private rateLimitRetries: number | 'until-aborted'

  constructor(config: MoonshotConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MOONSHOT_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'kimi-k3.1-pro-highspeed'
    this.maxTokens = config.maxTokens ?? 4096
    this.baseUrl = config.baseUrl ?? process.env.MOONSHOT_BASE_URL ?? 'https://api.moonshot.ai'
    this.completionsPath =
      config.completionsPath ?? process.env.MOONSHOT_COMPLETIONS_PATH ?? '/v1/chat/completions'
    this.modelMap = config.modelMap ?? {}
    this.onRateLimit = config.onRateLimit
    const rateLimitRetries = config.rateLimitRetries ?? 3
    if (
      rateLimitRetries !== 'until-aborted' &&
      (typeof rateLimitRetries !== 'number' ||
        !Number.isFinite(rateLimitRetries) ||
        !Number.isInteger(rateLimitRetries) ||
        rateLimitRetries < 0)
    ) {
      throw new TypeError(
        "Moonshot rateLimitRetries must be a nonnegative finite integer or 'until-aborted'.",
      )
    }
    this.rateLimitRetries = rateLimitRetries

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time.
    if (!this.apiKey) {
      throw new Error(
        'MOONSHOT_API_KEY is not set. Add it to your environment to use the Moonshot (Kimi) AI provider.',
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
    if (this.rateLimitRetries === 'until-aborted' && !params.signal) {
      throw new TypeError(
        "Moonshot rateLimitRetries 'until-aborted' requires params.signal for caller cancellation.",
      )
    }
    // Canonical catalog id (used everywhere else); translate to the upstream's
    // id only for the outbound request body via `modelMap`.
    const canonicalModel = params.model ?? this.defaultModel
    const model = this.modelMap[canonicalModel] ?? canonicalModel
    const maxTokens = params.maxTokens ?? this.maxTokens

    // The Responses transport is taken ONLY for a request that carries server
    // tools on an official Moonshot host (see `useResponsesPath`); every other
    // request keeps the chat-completions request below unchanged. On a custom
    // host the server tools cannot be served (chat completions has no server
    // tool support a re-host honors — the legacy `$web_search` built-in is
    // deprecated and not recommended by the vendor), so they are dropped with
    // one warning rather than forwarded into a body the host would 400 on.
    const responses = useResponsesPath(this.baseUrl, params.serverTools)
    if (!responses && params.serverTools?.length) {
      logger.warn(
        'Moonshot server tools are only served on Moonshot official API hosts; dropping them for this request',
        { baseUrl: this.baseUrl, dropped: params.serverTools.map((st) => st.name) },
      )
    }

    const body = responses
      ? buildResponsesBody(params, model, maxTokens, params.stream !== false, canonicalModel)
      : this.buildChatCompletionsBody(params, canonicalModel, model, maxTokens)

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `user`, which is the stable per-account abuse-attribution value.
    const path = responses ? '/v1/responses' : this.completionsPath
    const requestId = params.requestId ?? randomUUID()
    const call: MoonshotCallContext = {
      meta: { requestId, endpoint: `${this.baseUrl}${path}` },
      endUserId: params.endUserId,
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      'X-Mol-Request-Id': requestId,
    }

    // Kimi with reasoning enabled (especially on large multimodal/vision
    // prompts) regularly takes longer than 5 minutes to finish a streaming
    // response. 5 min was too aggressive — bumped to 15 min to accommodate
    // long-context + reasoning workloads. Caller can override via
    // params.signal if a tighter budget is needed.
    const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
    const signal = params.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)

    // Retry the SAME serialized request with capped, jittered exponential
    // backoff for rate limits (429) and overloaded (503) responses.
    const serializedBody = JSON.stringify(body)
    let response: Response | null = null
    let rejectedBody: string | undefined
    for (
      let attempt = 0;
      this.rateLimitRetries === 'until-aborted' || attempt <= this.rateLimitRetries;
      attempt++
    ) {
      // Only the CALLER's abort ends the loop here; this bond's own timeout is
      // a deadline answered by the fetch failure path below (a raw TimeoutError
      // must never escape the generator).
      if (params.signal?.aborted) throw params.signal.reason
      rejectedBody = undefined
      try {
        response = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers,
          body: serializedBody,
          signal,
        })
      } catch (error) {
        // The CALLER's own abort is theirs to see — the same exception the
        // mid-stream path deliberately keeps. Everything else reaching here is
        // a transport failure BEFORE any response arrived: DNS, TLS, a
        // connection reset, or this bond's own 15-minute default timeout
        // firing while awaiting the headers (the identical provider-owned
        // timeout the mid-stream path answers with a sanitized event). A raw
        // `TypeError: fetch failed` / `TimeoutError` escaping this generator
        // carries no `errorKey`, so the caller's error classification never
        // fires for that whole phase — answer with the sanitized event every
        // other failure of this method yields.
        if (params.signal?.aborted) throw error
        logger.error('Moonshot request failed before a response arrived', { error })
        yield {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        }
        return
      }

      if (response.status === 429 || response.status === 503) {
        // Read the body once: an unread body pins its connection, and only the
        // body says whether a 429 is a rate limit or an exhausted balance.
        try {
          rejectedBody = await response.text()
        } catch (error) {
          // Caller cancellation still ends the request; any other read failure only
          // loses the reason, so the body counts as read and the retry policy goes on.
          if (params.signal?.aborted) throw params.signal.reason
          logger.debug('Moonshot rejected response body could not be read', { error })
          rejectedBody = ''
        }
        const upstreamError = parseUpstreamError(rejectedBody)
        // An exhausted balance does not recover by waiting: a bounded retry
        // budget fails at once, while 'until-aborted' keeps the same request
        // pending so a long-running caller resumes when the account is recharged.
        const quotaExhausted = upstreamError?.type === QUOTA_EXHAUSTED_TYPE
        const willRetry =
          this.rateLimitRetries === 'until-aborted' ||
          (!quotaExhausted && attempt < this.rateLimitRetries)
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
          logger.warn(
            quotaExhausted
              ? 'Moonshot account balance exhausted, retrying until recharged'
              : 'Moonshot API rate limited, retrying',
            {
              status: response.status,
              attempt: attempt + 1,
              delayMs,
              ...(upstreamError ? { upstreamError } : {}),
            },
          )
          await waitForRetry(delayMs, signal)
          // The CALLER's own abort ends the retry and stays the caller's to
          // see, exactly as it is in this method's other two phases (the
          // pre-response catch rethrows it, and so does the mid-stream path).
          // Fall through to the error path below instead and a CANCELLED
          // request is answered with the DISCARDED response's message. Only
          // the caller's signal is rethrown: this bond's own timeout is a
          // deadline, not a cancellation, and keeps answering with the error
          // event.
          if (params.signal?.aborted) throw params.signal.reason
          if (signal.aborted) break
          continue
        }
      }
      break
    }

    if (!response!.ok) {
      // A 429/503 body was already read by the retry loop; a body reads only
      // once, so the error path reuses that text instead of asking the response
      // again (a second read throws "Body is unusable").
      let errorBody = rejectedBody ?? ''
      if (rejectedBody === undefined) {
        try {
          errorBody = await response!.text()
        } catch (error) {
          // Caller cancellation still ends the request; any other read failure
          // only loses the detail — the status is already known, and an
          // unreadable error body must never escape this generator as a raw
          // `TypeError: terminated` that reads as a crash, not an API answer.
          if (params.signal?.aborted) throw params.signal.reason
          logger.warn('Moonshot API error body could not be read', {
            status: response!.status,
            error,
          })
        }
      }
      let detail = `HTTP ${response!.status}`
      try {
        const parsed = JSON.parse(errorBody) as { error?: { message?: string } }
        if (parsed.error?.message) detail = parsed.error.message
      } catch (_error) {
        // Error body is not JSON — use raw text as detail if short enough
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      logger.error('Moonshot API error', { status: response!.status, detail, errorBody })
      const clientMessage =
        response!.status === 429 && parseUpstreamError(errorBody)?.type === QUOTA_EXHAUSTED_TYPE
          ? 'AI service is unavailable right now. Please try again later.'
          : response!.status === 429
            ? 'AI rate limit exceeded. Please try again shortly.'
            : response!.status === 401
              ? 'AI service configuration error.'
              : response!.status === 400 &&
                  /prompt is too long|too many tokens|token.*limit|context.*length/i.test(detail)
                ? "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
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
        logger.error('Moonshot API returned a non-JSON success body', {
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
      // `countSearches: true` — the Responses path is only taken for requests
      // carrying server tools, so this response's `web_search_call` items are
      // always meterable here (see responses.ts for the billing basis).
      yield* responses
        ? parseResponsesNonStreaming(data, model, true)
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

    // Streaming: parse SSE events. A body that dies MID-STREAM (a connection
    // reset, a proxy cut, the transport's own timeout firing) rejects
    // `reader.read()` and the raw TypeError/DOMException would escape this
    // generator — no `errorKey`, so i18n and the caller's error classification
    // never fire, and the consumer sees a crash where every other failure of
    // this method yields the sanitized error event. The CALLER's own abort is
    // the one exception: it is the caller's act, and rethrowing its reason is
    // what every abort-aware consumer expects.
    try {
      yield* responses
        ? parseResponsesStream(response!, model, {
            meta: call.meta,
            endUserId: params.endUserId,
            countSearches: true,
          })
        : this.parseStreamingResponse(response!, call)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('Moonshot stream body died mid-response', { error })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
    }
  }

  /**
   * Build the request body for `POST {baseUrl}{completionsPath}` — the
   * OpenAI-compatible chat-completions transport, unchanged for requests
   * without server tools.
   *
   * Server tools never ride this body: a request carrying them takes the
   * Responses transport on an official Moonshot host (`useResponsesPath`), and
   * on a custom host `chat()` drops them with a warning — chat completions has
   * no server-tool support a re-host honors (the legacy `$web_search` built-in
   * is deprecated and not recommended by the vendor).
   *
   * @param params - The caller's chat parameters.
   * @param canonicalModel - The catalog model id (family gates below use it).
   * @param model - The resolved upstream model id (after `modelMap`).
   * @param maxTokens - The resolved output-token limit.
   * @returns The JSON request body.
   */
  private buildChatCompletionsBody(
    params: ChatParams,
    canonicalModel: string,
    model: string,
    maxTokens: number,
  ): Record<string, unknown> {
    const messages = this.formatMessages(params.messages, params.system)

    const body: Record<string, unknown> = {
      // BYO / provider-native tunables (top_k, top_p, …). Spread FIRST so the
      // structural fields below always win and cannot be broken.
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

    // Function tools executed by the caller.
    const functions = params.tools?.length ? this.formatTools(params.tools) : []
    if (functions.length > 0) {
      body.tools = functions
      // Honor forced tool choice (discovery mode relies on it — an unenforced
      // 'required' lets the model narrate the call as text instead of emitting
      // tool_use). OpenAI-compatible forms; 'auto' is the API default → omit.
      if (params.toolChoice === 'required') {
        body.tool_choice = 'required'
      } else if (typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool') {
        body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
      }
    }

    // Model-family thinking rules (platform.kimi.ai docs, verified 2026-07-28;
    // effort levels re-read 2026-12-28, see effort.ts):
    // - kimi-k3*: thinking is ALWAYS ON and the K2.x `thinking` param is
    //   unsupported (sending {type:"disabled"} is explicitly rejected). Depth
    //   rides the top-level reasoning_effort: low | high | max (default max);
    //   kimi-k3.2-flash adds medium and xhigh.
    // - kimi-k2.7-code: thinking always on, no reasoning_effort — send neither.
    // - other kimi-k2.x: thinking on/off via `thinking: {type:"disabled"}`;
    //   reasoning_effort (minimal..high) is accepted though undocumented.
    // Family-gate on the CANONICAL id: `model` is the mapped upstream id on
    // re-hosts (`moonshotai/Kimi-K3`), which these prefixes never match — so
    // every US turn fell into the env-default branch and sent
    // `thinking: {type:"disabled"}` to forced-thinking models, a param the
    // native API explicitly rejects (DeepInfra merely ignores it today).
    if (isK3Model(canonicalModel)) {
      const effort = params.thinking?.effort
      if (acceptsEffort(canonicalModel, effort)) {
        body.reasoning_effort = effort
      }
      // No effort resolved → omit and let the upstream default (max) apply.
    } else if (canonicalModel.startsWith('kimi-k2.7-code')) {
      // Forced thinking, no depth knob — nothing to send.
    } else if (params.thinking) {
      // Prefer a caller-resolved native value from the model catalog; fall back
      // to the budget threshold. NOTE: Moonshot's official docs expose only
      // thinking on/off for K2.x — current k2.x catalog entries are
      // fixed-effort and never set params.thinking, so this branch only fires
      // for explicit callers.
      body.reasoning_effort = params.thinking.effort ?? budgetToEffort(params.thinking.budgetTokens)
    } else {
      // Default: read from env so callers can tune kimi's reasoning level
      // without touching code. Supported values:
      //   - 'disabled' (default) — fully disables thinking via
      //     `thinking: {type: "disabled"}`. Fastest, least accurate.
      //   - 'minimal' | 'low' | 'medium' | 'high' — sets `reasoning_effort`.
      //     Note: on kimi-k2.6, `minimal` still produces ~1000 chars of
      //     reasoning_content per turn (~5x slower than disabled but more
      //     reliable for complex multi-step tasks).
      const effort = (process.env.KIMI_REASONING_EFFORT || 'disabled').toLowerCase()
      if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') {
        body.reasoning_effort = effort
      } else {
        body.thinking = { type: 'disabled' }
      }
    }
    if (params.temperature !== undefined) {
      body.temperature = params.temperature
    }

    return body
  }

  /**
   * Converts internal `ChatMessage` objects to the OpenAI-compatible message format.
   * System prompt is prepended as a system role message; a `role: 'system'`
   * message inside `messages` is delivered in its place in the conversation.
   *
   * @param messages - The chat messages to format.
   * @param system - Optional system prompt to prepend.
   * @returns The formatted messages array for the Moonshot API.
   */
  private formatMessages(messages: ChatMessage[], system?: string): Array<Record<string, unknown>> {
    const formatted: Array<Record<string, unknown>> = []

    if (system) {
      formatted.push({ role: 'system', content: system })
    }

    for (const m of messages) {
      // A `role: 'system'` message in `messages` is delivered in place (after
      // the `system` parameter, when set) — never dropped or deduplicated.

      if (typeof m.content === 'string') {
        formatted.push({
          role: m.role,
          content: m.content,
          ...(m.role === 'assistant' && m.reasoning ? { reasoning_content: m.reasoning } : {}),
        })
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
          case 'document':
            // Not sendable natively. Skipping the block SILENTLY would leave
            // the model answering blind to the attachment with no error
            // anywhere — surface it as a text placeholder instead, the same
            // contract the Anthropic bond applies to its unsupported blocks.
            parts.push({
              type: 'text',
              text: `[Document attachment (${block.mediaType}) — not supported by this provider]`,
            })
            break
          case 'audio':
            parts.push({
              type: 'text',
              text: `[Audio attachment (${block.mediaType}) — not supported by this provider]`,
            })
            break
          case 'video':
            parts.push({
              type: 'text',
              text: `[Video attachment (${block.mediaType}) — not supported by this provider]`,
            })
            break
          default:
            // Every ContentBlock variant above is mapped; nothing to drop.
            break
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
        // Assistant message with tool calls — replay reasoning_content so
        // preserved-thinking models (kimi-k3, kimi-k2.7-code) keep reasoning
        // continuity through the tool loop. The typed ChatMessage.reasoning
        // field is preferred; the legacy untyped `_reasoning` stays as a
        // fallback for older callers.
        const legacyReasoning = '_reasoning' in m ? m._reasoning : undefined
        formatted.push({
          role: 'assistant',
          content: parts.length > 0 ? parts : null,
          reasoning_content:
            m.reasoning ?? (typeof legacyReasoning === 'string' ? legacyReasoning : ''),
          tool_calls: toolCalls,
        })
      } else if (m.role === 'assistant' && m.reasoning) {
        // Plain assistant turn that carried reasoning — replay it too.
        formatted.push({
          role: 'assistant',
          content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
          reasoning_content: m.reasoning,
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
   * @returns The formatted tools array for the Moonshot API.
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
              // API returned malformed tool argument JSON — fall back to empty object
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
          prompt_tokens_details?: { cached_tokens?: number }
        }
      | undefined
    // prompt_tokens INCLUDES cached tokens on OpenAI-compatible APIs — report
    // the cached portion separately (cacheReadPricePerMTok) and only the fresh
    // remainder as inputTokens, matching the other bonds' semantics.
    const reasoning = usage?.completion_tokens_details?.reasoning_tokens
    const cachedTokens = usage?.prompt_tokens_details?.cached_tokens ?? 0
    yield {
      type: 'done',
      usage: {
        inputTokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cachedTokens),
        outputTokens: usage?.completion_tokens ?? 0,
        ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
        ...(cachedTokens ? { cacheReadInputTokens: cachedTokens } : {}),
      },
    }
  }

  /**
   * Parses a streaming SSE response from the Moonshot API (OpenAI-compatible format),
   * yielding `ChatEvent` objects as they arrive.
   *
   * @param response - The fetch Response with an SSE body stream.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: MoonshotCallContext,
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
    const state: MoonshotStreamState = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

    // Track pending tool calls (accumulated across deltas)
    const pendingTools: Map<number, PendingToolCall> = new Map()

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
            // Accumulated streaming tool args are malformed JSON — fall back to empty object
          }
          yield { type: 'tool_use', id: pending.id, name: pending.name, input }
        }
        pendingTools.clear()
      }
    } finally {
      // Cancel the body whenever this generator stops before the stream is
      // exhausted — a mid-stream SSE `error` event (rate-limit/overload) or a
      // consumer that stops iterating. A live-but-unread body holds its
      // connection out of the pool until GC reclaims it. Cancel is a no-op on
      // an exhausted stream, and best-effort overall: a body already destroyed
      // by a caller abort or a connection reset must not turn cleanup into a
      // secondary failure.
      try {
        await reader.cancel()
      } catch (_error) {
        // Best-effort release only — the body may already be destroyed, or the
        // transport may not expose cancel; the lock release below still runs.
      }
      reader.releaseLock()
    }

    // See the non-streaming path: cached tokens are reported separately and
    // subtracted from inputTokens (prompt_tokens includes them).
    yield {
      type: 'done',
      usage: {
        inputTokens: Math.max(0, state.inputTokens - state.cacheReadTokens),
        outputTokens: state.outputTokens,
        ...(state.reasoningOutputTokens !== undefined
          ? { reasoningOutputTokens: state.reasoningOutputTokens }
          : {}),
        ...(state.cacheReadTokens ? { cacheReadInputTokens: state.cacheReadTokens } : {}),
      },
      provider: call.meta,
    }
  }

  /**
   * Processes an array of SSE lines from the Moonshot streaming response, yielding
   * ChatEvent objects for text, thinking, tool use, and tool completion.
   *
   * @param lines - Raw SSE lines to process.
   * @param pendingTools - Mutable map tracking tool call deltas accumulated across chunks.
   * @param state - Mutable token usage counters.
   * @yields {ChatEvent} Chat events extracted from the SSE lines.
   */
  private *processSSELines(
    lines: string[],
    pendingTools: Map<number, PendingToolCall>,
    state: MoonshotStreamState,
    call: MoonshotCallContext,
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
          logger.error('Moonshot streaming error event', {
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
              prompt_tokens_details?: { cached_tokens?: number }
            }
          | undefined
        if (usage) {
          const reasoning = usage.completion_tokens_details?.reasoning_tokens
          if (typeof reasoning === 'number') state.reasoningOutputTokens = reasoning
          if (usage.prompt_tokens) state.inputTokens = usage.prompt_tokens
          if (usage.completion_tokens) state.outputTokens = usage.completion_tokens
          if (usage.prompt_tokens_details?.cached_tokens)
            state.cacheReadTokens = usage.prompt_tokens_details.cached_tokens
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
            // immediately.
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
              // Tool args accumulated from SSE deltas are malformed JSON — fall back to empty object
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
      } catch (_error) {
        logger.debug('Skipping malformed SSE JSON line', { json })
      }
    }
  }
}

/**
 * Creates a Moonshot (Kimi) AI provider instance.
 *
 * @param config - Moonshot-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by the Moonshot Chat Completions API.
 */
export function createProvider(config?: MoonshotConfig): AIProvider {
  return new MoonshotAIProvider(config)
}
