/**
 * MiniMax implementation of AIProvider.
 *
 * Two request paths, chosen per request: requests carrying server tools
 * (`params.serverTools`, e.g. web search) go to the official MiniMax
 * Responses API (`{baseUrl}/v1/responses`, see `responses.ts`) when the base
 * URL is one of MiniMax's own hosts, and everything else — including every
 * request on a custom baseUrl — uses the MiniMax API's OpenAI-compatible
 * chat-completions transport, unchanged.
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
import type { MiniMaxConfig } from './types.js'

/**
 * MiniMax's own API hosts — the only ones assumed to serve the Responses API
 * (`/v1/responses`, the exclusive home of the `web_search` server tool,
 * https://platform.minimax.io/docs/guides/server-tools.md). `api.minimax.io`
 * is the international platform the vendor's OpenAPI names as its server;
 * `api.minimaxi.com` is the mainland-China platform (see the baseUrl comment
 * in the constructor). Any other base URL is an OpenAI-compatible re-host,
 * which serves neither `/v1/responses` nor server tools.
 */
const MINIMAX_API_HOSTS = new Set(['api.minimax.io', 'api.minimaxi.com'])

/** The URL's normalized hostname, without a port or a trailing DNS root dot. */
function normalizedHostname(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).hostname.replace(/\.$/, '')
  } catch (_error) {
    return undefined
  }
}

/** Whether a base URL addresses one of MiniMax's own API platforms. */
function isOfficialMiniMaxHost(baseUrl: string): boolean {
  return (
    normalizedHostname(baseUrl) !== undefined &&
    MINIMAX_API_HOSTS.has(normalizedHostname(baseUrl) ?? '')
  )
}

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports, canonical implementation in `@molecule/api-ai-deepseek`.
 */
interface MiniMaxCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable token usage counters shared across SSE line-processing calls. */
interface MiniMaxStreamState {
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
 * How a MiniMax model line behaves on this endpoint — the one place a new
 * generation is added.
 *
 * - `m2`: text-only. Thinking is always on upstream and takes no param.
 * - `m3`: multimodal. `thinking: {type: "adaptive" | "disabled"}` is its only
 *   control — it has no depth levels and ignores `reasoning_effort`.
 * - `effort`: multimodal. ALWAYS thinks (`disabled` is a 400) and tunes depth
 *   with `reasoning_effort` (`low|medium|high|xhigh|max`, API default `max`).
 */
type MiniMaxModelLine = 'm2' | 'm3' | 'effort'

/**
 * The line a model belongs to, read from the CANONICAL (catalog) id — a
 * re-host's `modelMap` translates to the upstream id for the outbound body
 * only, so the mapped id (`MiniMaxAI/MiniMax-M3`) never matches these.
 *
 * An M-series id that matches no line here REFUSES rather than guesses: the
 * guess would be the M2 shape, which drops every image and ignores the effort
 * level — the model answers blind to attachments with no error anywhere. The
 * catalog's live dispatch probe sends every added entry through here, so the
 * refusal names the fix before that entry can ship.
 *
 * The `m3` and `effort` lines were re-verified 2026-12-04 on
 * platform.minimax.io (text-chat-openai reference + text-generation guide).
 * `m2` is as verified 2026-08-28: M2.x is retired upstream since 2026-11-18
 * and no longer documented.
 *
 * @param model - The model id (catalog `minimax-m4` or native `MiniMax-M4`).
 * @returns The line the id belongs to.
 * @throws {Error} For an M-series id that matches no line here.
 */
function modelLine(model: string): MiniMaxModelLine {
  if (/^minimax-m4/i.test(model)) return 'effort'
  if (/^minimax-m3\.1/i.test(model)) return 'effort'
  if (/^minimax-m3/i.test(model)) return 'm3'
  if (/^minimax-m2/i.test(model)) return 'm2'
  if (/^minimax-m\d/i.test(model)) {
    throw new Error(
      `MiniMax model "${model}" is not mapped in @molecule/api-ai-minimax yet — add its line to ` +
        'modelLine() in provider.ts. The bond cannot know whether it takes images or a ' +
        'reasoning_effort, and will not guess.',
    )
  }
  // Any other id (not an M-series model) has always gone out as M2 does.
  return 'm2'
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

/**
 * MiniMax AI provider that implements the `AIProvider` interface
 * using MiniMax's OpenAI-compatible Chat Completions API with support
 * for streaming, tool use, and reasoning.
 */
class MiniMaxAIProvider implements AIProvider {
  readonly name = 'minimax'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private completionsPath: string
  private modelMap: Record<string, string>
  private onRateLimit?: AiRateLimitCallback

  constructor(config: MiniMaxConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.MINIMAX_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'minimax-m4'
    this.maxTokens = config.maxTokens ?? 4096
    this.completionsPath =
      config.completionsPath ?? process.env.MINIMAX_COMPLETIONS_PATH ?? '/v1/chat/completions'
    this.modelMap = config.modelMap ?? {}
    this.onRateLimit = config.onRateLimit
    // `api.minimax.io` is MiniMax's INTERNATIONAL host. The previous default,
    // `api.minimax.chat`, rejected a valid international key with
    // `invalid api key (2049)` (401) — MiniMax scopes keys per host, so a key
    // minted on one region never authenticates against the other. That read as
    // a bad key for as long as it was wrong; it was the URL. Mainland-China
    // deployments point MINIMAX_BASE_URL at `https://api.minimaxi.com`.
    this.baseUrl = config.baseUrl ?? process.env.MINIMAX_BASE_URL ?? 'https://api.minimax.io'

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time.
    if (!this.apiKey) {
      throw new Error(
        'MINIMAX_API_KEY is not set. Add it to your environment to use the MiniMax AI provider.',
      )
    }
  }

  /**
   * Build the request body for `POST {baseUrl}{completionsPath}` — the
   * OpenAI-compatible chat-completions wire this bond has always spoken.
   *
   * Server tools are NOT merged here: they exist only on the official
   * MiniMax Responses API, so a request that carries them either takes the
   * Responses path (official host, see `chat()`) or has them dropped with a
   * warning (custom host). A chat-completions body never carries one.
   *
   * @param params - The caller's chat parameters.
   * @param model - The resolved model id (catalog id or modelMap translation).
   * @param line - The model's line (see {@link modelLine}).
   * @param maxTokens - The resolved output-token limit.
   * @param useStream - Whether to request an SSE stream.
   * @returns The JSON request body.
   */
  private buildChatCompletionsBody(
    params: ChatParams,
    model: string,
    line: MiniMaxModelLine,
    maxTokens: number,
    useStream: boolean,
  ): Record<string, unknown> {
    const messages = this.formatMessages(
      params.messages,
      params.system,
      params.cacheControl,
      // M3 and newer are natively multimodal (M2.x is text-only) — forward
      // image blocks for them; both the native host and the DeepInfra re-host
      // accept the OpenAI image_url data-URI form. Gate on the CANONICAL id:
      // the mapped upstream id never matches the family anchors.
      line !== 'm2',
    )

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
      stream: useStream,
      ...(useStream ? { stream_options: { include_usage: true } } : {}),
    }

    // Custom (function) tools in OpenAI format.
    const allTools = params.tools?.length ? this.formatTools(params.tools) : []
    if (allTools.length > 0) {
      body.tools = allTools
      // Honor forced tool choice (discovery mode relies on it — an unenforced
      // 'required' lets the model narrate the call as text instead of emitting
      // tool_use). OpenAI-compatible forms; 'auto' is the API default → omit.
      if (params.toolChoice === 'required') {
        body.tool_choice = 'required'
      } else if (typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool') {
        body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
      }
    }

    // MiniMax's native API has no thinking budget. What a request may send
    // depends on the model's line (see modelLine) — gate on the CANONICAL id:
    // `model` is the mapped upstream id on re-hosts (`MiniMaxAI/MiniMax-M3`),
    // which the `minimax-m3` anchors never match — that omission left thinking
    // defaulted ON for every US turn.
    if (line === 'effort') {
      // ALWAYS thinks — `disabled` is a 400, so never send it (not even for
      // tool-less calls that omit the thinking block). Depth via
      // reasoning_effort when the caller resolved a level; omitted, the
      // upstream default is `max`.
      body.thinking = { type: 'adaptive' }
      if (params.thinking?.effort) {
        body.reasoning_effort = params.thinking.effort
      }
    } else if (line === 'm3') {
      // M3 takes `thinking: {type: "adaptive" | "disabled"}` (the
      // OpenAI-compatible endpoint defaults to adaptive when omitted).
      // Synthase runs M3 as a non-thinking executor (like DeepSeek), so
      // explicitly disable unless thinking was requested.
      body.thinking = { type: params.thinking ? 'adaptive' : 'disabled' }
      if (!params.thinking) {
        // Open-weights re-hosts (DeepInfra) IGNORE the native `thinking` param
        // and default reasoning ON — only `chat_template_kwargs.enable_thinking`
        // reaches the template there. The native host accepts both together
        // (verified live 2026-08-28), so send both and each host honors its own.
        body.chat_template_kwargs = { enable_thinking: false }
      }
    }
    // `m2` (and any other id): thinking is always on upstream and takes no param.
    // Keep thinking out of the visible message: with reasoning_split, thinking
    // arrives in `reasoning_content` (parsed below) instead of inline
    // <think>…</think> text inside `content`.
    body.reasoning_split = true
    if (!params.thinking && params.temperature !== undefined) {
      body.temperature = params.temperature
    }

    return body
  }

  /**
   * Sends a chat request and yields streamed events (text chunks, tool use, done/error).
   *
   * @param params - Chat parameters including messages, model, system prompt, and tools.
   * @yields {ChatEvent} Chat events including text chunks, tool use requests, done signals, and errors.
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    // Canonical catalog id (used everywhere else); translate to the upstream's
    // id only for the outbound request body via `modelMap`.
    const canonicalModel = params.model ?? this.defaultModel
    // Resolved BEFORE anything is sent: an unmapped generation throws here
    // (see modelLine), not after a request has gone out.
    const line = modelLine(canonicalModel)
    const model = this.modelMap[canonicalModel] ?? canonicalModel
    const maxTokens = params.maxTokens ?? this.maxTokens

    // The request goes to `{baseUrl}/v1/responses` ONLY when it carries server
    // tools AND the base URL is one of MiniMax's official hosts (see
    // MINIMAX_API_HOSTS): the server-side `web_search` tool is served solely
    // by the official Responses API, never by chat/completions. Every other
    // request takes the existing chat-completions path unchanged.
    const serverTools = params.serverTools ?? []
    const useResponses = serverTools.length > 0 && isOfficialMiniMaxHost(this.baseUrl)
    if (serverTools.length > 0 && !useResponses) {
      // A custom baseUrl is an OpenAI-compatible re-host: it serves neither
      // `/v1/responses` nor server tools. Silently merging a server-tool
      // marker into a chat-completions `tools` array would send the host an
      // unknown tool type it can only misinterpret, and dropping it silently
      // would leave the model answering without the search the caller asked
      // for — so the drop is announced (one warn), the same rule the OpenAI
      // bond applies on custom hosts.
      logger.warn(
        'MiniMax server tools dropped — they are served only on the official MiniMax Responses API (/v1/responses on api.minimax.io); this request stays on /v1/chat/completions',
        { host: normalizedHostname(this.baseUrl), serverTools: serverTools.map((st) => st.type) },
      )
    }

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `user`, which is the stable per-account abuse-attribution value.
    // Minted before the body is built: the Responses body carries it as
    // `metadata.mol_request_id` so the vendor echoes it back on every event.
    const requestId = params.requestId ?? randomUUID()
    const useStream = params.stream !== false

    const body = useResponses
      ? buildResponsesBody(params, model, maxTokens, useStream, requestId)
      : this.buildChatCompletionsBody(params, model, line, maxTokens, useStream)
    const path = useResponses ? '/v1/responses' : this.completionsPath

    const call: MiniMaxCallContext = {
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
    let rejectedBody: string | undefined
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      rejectedBody = undefined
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
        // mid-stream path answers with a sanitized event). A raw
        // `TypeError: fetch failed` / `TimeoutError` escaping this generator
        // carries no `errorKey`, so the caller's error classification never
        // fires for that whole phase — answer with the sanitized event every
        // other failure of this method yields.
        if (params.signal?.aborted) throw error
        logger.error('MiniMax request failed before a response arrived', { error })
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
          // Caller cancellation still ends the request; any other read failure
          // only loses the reason, so the body counts as read and the retry
          // policy goes on (the same guard the moonshot bond applies).
          if (params.signal?.aborted) throw params.signal.reason
          logger.debug('MiniMax rejected response body could not be read', { error })
          rejectedBody = ''
        }
        const upstreamError = parseUpstreamError(rejectedBody)
        const willRetry = attempt < MAX_RETRIES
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
          logger.warn('MiniMax API rate limited, retrying', {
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
            // `signal.aborted` check below notices. The window is real: the
            // body read above is an await point between the 429 arriving and
            // this sleep.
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
          // pre-response catch rethrows it, and so does the mid-stream path:
          // "rethrowing its reason is what every abort-aware consumer
          // expects"). Fall through to the error path below instead and a
          // CANCELLED request is answered with the DISCARDED response's
          // message — "AI rate limit exceeded. Please try again shortly." — so
          // a user who pressed Stop saw a rate-limit error and the caller's
          // abort/retry handling never fired. Only the caller's signal is
          // rethrown: this bond's own 5-minute default timeout is a deadline,
          // not a cancellation, and keeps answering with the error event.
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
          logger.warn('MiniMax API error body could not be read', {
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
        // JSON.parse of error body failed — fall back to raw text; parse failure is not actionable
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      logger.error('MiniMax API error', { status: response!.status, detail, errorBody })
      const clientMessage =
        response!.status === 429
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

    // Whatever the transport exposes about this call — the handle a vendor
    // investigation needs (DeepSeek's edge answers `x-ds-trace-id`).
    const traceId =
      response!.headers.get('x-request-id') ??
      response!.headers.get('request-id') ??
      response!.headers.get('x-ds-trace-id') ??
      undefined
    if (traceId) call.meta.traceId = traceId

    if (params.stream === false) {
      // A 2xx body that is not JSON (a proxy/WAF interstitial, a captive
      // portal) must yield the error event like every other failure — a raw
      // SyntaxError thrown out of this generator carries no errorKey and
      // surfaces as a crash, not an API error the caller can classify.
      let data: Record<string, unknown>
      try {
        data = (await response!.json()) as Record<string, unknown>
      } catch (error) {
        logger.error('MiniMax API returned a non-JSON success body', {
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
      yield* useResponses ? parseResponsesNonStreaming(data) : this.parseNonStreamingResponse(data)
      return
    }

    // Streaming: parse SSE events. A body that dies MID-STREAM (a connection
    // reset, a proxy cut, the transport's own timeout firing) rejects
    // `reader.read()` and the raw TypeError/DOMException would escape this
    // generator — no `errorKey`, so i18n and the caller's error classification
    // never fire, and the consumer sees a crash where every other failure of
    // this method yields the sanitized error event. The CALLER's own abort is
    // the one exception: it is the caller's act, and rethrowing its reason is
    // what every abort-aware consumer expects.
    try {
      yield* useResponses
        ? parseResponsesStream(response!, call.meta, call.endUserId)
        : this.parseStreamingResponse(response!, call)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('MiniMax stream body died mid-response', { error })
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
   * Image blocks are forwarded only for vision-capable models (the `m3` and
   * `effort` lines); text-only `m2` models get them skipped.
   *
   * @param messages - The chat messages to format.
   * @param system - Optional system prompt to prepend.
   * @param cacheControl - Optional cache hint for the system prompt block.
   * @param cacheControl.type - Ephemeral cache policy label expected by MiniMax.
   * @param supportsImages - Whether the target model accepts image input.
   * @returns The formatted messages array for the MiniMax API.
   */
  private formatMessages(
    messages: ChatMessage[],
    system?: string,
    cacheControl?: { type: string },
    supportsImages = false,
  ): Array<Record<string, unknown>> {
    const formatted: Array<Record<string, unknown>> = []

    if (system) {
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
            // M3 and newer are natively multimodal; M2.x is text-only. Dropping an
            // image SILENTLY (the pre-M3 behavior for every model) made the
            // model answer blind to attachments with no error anywhere.
            if (supportsImages) {
              parts.push({
                type: 'image_url',
                image_url: { url: `data:${block.mediaType};base64,${block.data}` },
              })
            }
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
   * @returns The formatted tools array for the MiniMax API.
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
              // Fall back to empty object — malformed tool arguments are non-fatal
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
   * Parses a streaming SSE response from the MiniMax API (OpenAI-compatible format),
   * yielding `ChatEvent` objects as they arrive.
   *
   * @param response - The fetch Response with an SSE body stream.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: MiniMaxCallContext,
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
    const state: MiniMaxStreamState = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }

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
            // Fall back to empty object — incomplete args at stream end are non-fatal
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
   * Processes an array of SSE lines from the MiniMax streaming response, yielding
   * ChatEvent objects for text, thinking, tool use, and tool completion.
   *
   * @param lines - Raw SSE lines to process.
   * @param pendingTools - Mutable map tracking tool call deltas accumulated across chunks.
   * @param state - Mutable token usage counters.
   * @param call - The request's identity: the answer's own `id` and `model` are
   *   recorded on `call.meta`, and any echo of the request is verified.
   * @yields {ChatEvent} Chat events extracted from the SSE lines.
   */
  private *processSSELines(
    lines: string[],
    pendingTools: Map<number, PendingToolCall>,
    state: MiniMaxStreamState,
    call: MiniMaxCallContext,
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
          logger.error('MiniMax streaming error event', {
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
              // Fall back to empty object — malformed tool arguments are non-fatal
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
 * Creates a MiniMax AI provider instance.
 *
 * @param config - MiniMax-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by the MiniMax Chat Completions API.
 */
export function createProvider(config?: MiniMaxConfig): AIProvider {
  return new MiniMaxAIProvider(config)
}
