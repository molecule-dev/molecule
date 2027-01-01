/**
 * xAI Grok implementation of AIProvider.
 *
 * Calls xAI's Responses API (`/v1/responses`, see `responses.ts`) when the
 * request carries server tools (e.g. web search — served ONLY there) and the
 * base URL is xAI's own host, and `/v1/chat/completions` for everything else
 * (xAI's OpenAI-compatible endpoint, plus any compatible proxy base URL).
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
  TokenUsage,
} from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'

const logger = getLogger()

import {
  buildResponsesBody,
  parseResponsesNonStreaming,
  parseResponsesStream,
} from './responses.js'
import type { XaiConfig } from './types.js'

/** xAI's own API host — the only one assumed to serve `/v1/responses`. */
const XAI_API_HOST = 'api.x.ai'

/** The URL's normalized hostname, without a port or a trailing DNS root dot. */
function normalizedHostname(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).hostname.replace(/\.$/, '')
  } catch (_error) {
    return undefined
  }
}

/** Whether a base URL addresses xAI's own API rather than a compatible service. */
function isXaiEndpoint(baseUrl: string): boolean {
  return normalizedHostname(baseUrl) === XAI_API_HOST
}

/**
 * Decide whether a request takes the Responses transport.
 *
 * The request goes to `{baseUrl}/v1/responses` ONLY when BOTH hold:
 *
 * 1. it carries server tools (`params.serverTools` with at least one entry),
 *    and
 * 2. the base URL is xAI's official API host (`api.x.ai`).
 *
 * Web search exists ONLY on the Responses API — chat completions rejects every
 * server-tool marker with the vendor's own 4xx (verified live 2026-12-06), so
 * a marker on the official host is routed there rather than known to fail. A
 * compatible proxy base URL makes no such guarantee: this bond only assumes
 * `/v1/responses` exists on xAI's own host, so a server tool on any other host
 * CANNOT be served — the caller's request stays on chat completions and the
 * server tools are dropped with one `logger.warn` (the same rule the openai
 * bond applies on custom hosts), instead of forwarding a request documented to
 * be rejected. Every request WITHOUT server tools keeps the chat-completions
 * path unchanged, whatever the host.
 *
 * @param params - The caller's chat parameters.
 * @param baseUrl - The configured base URL.
 * @returns Whether to use the Responses transport.
 */
function useResponsesPath(params: ChatParams, baseUrl: string): boolean {
  return (params.serverTools?.length ?? 0) > 0 && isXaiEndpoint(baseUrl)
}

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface XaiCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/**
 * Normalize xAI Chat Completions usage, where completion_tokens excludes
 * reasoning. Keep the raw completion count for existing meters.
 *
 * @param completionTokens - The provider's completion token count.
 * @param reasoning - The provider's reasoning token count, when reported.
 * @returns The complete output count and its reasoning breakdown.
 */
function outputUsage(
  completionTokens: number,
  reasoning: number | null | undefined,
): Pick<TokenUsage, 'outputTokens' | 'reasoningOutputTokens' | 'meteredOutputTokens'> {
  return {
    outputTokens: completionTokens + (reasoning ?? 0),
    ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
    ...(reasoning ? { meteredOutputTokens: completionTokens } : {}),
  }
}

/** Mutable token usage counters shared across SSE line-processing calls. */
interface XaiStreamState {
  /** Total prompt tokens (cached + uncached), as reported by the API. */
  inputTokens: number
  completionTokens: number
  reasoningOutputTokens?: number
  /** Cached prompt tokens (subset of inputTokens), from prompt_tokens_details. */
  cachedTokens: number
  /**
   * Server-side tool invocations the provider reported
   * (`usage.num_server_side_tools_used`, a combined count across server
   * tools) — read only when the request asked for a server tool.
   */
  serverSideToolsUsed?: number
}

/**
 * Fallback: map thinking budget tokens to an xAI reasoning_effort level when the
 * caller didn't resolve a native value from the model catalog. Current Grok
 * models accept `low | medium | high | xhigh` (grok-4.7, default `high`) or
 * `none | low | medium | high` (grok-4.3, default `low`) —
 * callers should prefer passing `thinking.effort` with one of those values.
 *
 * @param budgetTokens - Requested thinking budget in tokens.
 * @returns Either `'high'` or `'low'` for the upstream effort hint.
 */
function budgetToEffort(budgetTokens: number): string {
  return budgetTokens >= 8_000 ? 'high' : 'low'
}

/**
 * Read the upstream's explanation from a rejected response body: its error
 * `type` (or `code`) and `message`, the message bounded to 500 characters.
 *
 * @param text - The rejected response's body text.
 * @returns The upstream error, or `undefined` when the body carried neither field.
 */
function parseUpstreamError(text: string): { type?: string; message?: string } | undefined {
  let payload: {
    error?: { type?: unknown; code?: unknown; message?: unknown } | string | null
    code?: unknown
  } | null
  try {
    payload = JSON.parse(text) as typeof payload
  } catch (_error) {
    // Not JSON (a proxy's error page, plain text): a short body is the message itself.
    const trimmed = text.trim()
    return trimmed && trimmed.length <= 500 ? { message: trimmed } : undefined
  }
  // xAI uses both OpenAI-style nested errors and { code, error: '<message>' }.
  const error =
    typeof payload?.error === 'object' && payload.error !== null ? payload.error : undefined
  const type =
    typeof error?.type === 'string'
      ? error.type
      : typeof error?.code === 'string'
        ? error.code
        : typeof payload?.code === 'string'
          ? payload.code
          : undefined
  const message =
    typeof error?.message === 'string'
      ? error.message.slice(0, 500)
      : typeof payload?.error === 'string'
        ? payload.error.slice(0, 500)
        : undefined
  if (!type && !message) return undefined
  return { ...(type ? { type } : {}), ...(message ? { message } : {}) }
}

/**
 * xAI Grok AI provider that implements the `AIProvider` interface: xAI's
 * Responses API (`/v1/responses`) for server-tool requests on xAI's own host
 * (web search lives only there — see `useResponsesPath` and `responses.ts`),
 * and the OpenAI-compatible Chat Completions API for everything else, with
 * support for streaming, tool use, and reasoning.
 */
class XaiAIProvider implements AIProvider {
  readonly name = 'xai'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private onRateLimit?: AiRateLimitCallback

  constructor(config: XaiConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.XAI_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'grok-4.7'
    this.maxTokens = config.maxTokens ?? 4096
    this.baseUrl = config.baseUrl ?? process.env.XAI_BASE_URL ?? 'https://api.x.ai'
    this.onRateLimit = config.onRateLimit

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time.
    if (!this.apiKey) {
      throw new Error(
        'XAI_API_KEY is not set. Add it to your environment to use the xAI Grok AI provider.',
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
    const model = params.model ?? this.defaultModel
    const maxTokens = params.maxTokens ?? this.maxTokens
    const useStream = params.stream !== false
    const isResponses = useResponsesPath(params, this.baseUrl)

    // A server tool on a host other than xAI's own API cannot be served (see
    // useResponsesPath): keep the chat-completions request and drop the tools
    // with one warning instead of forwarding a request the vendor documents to
    // reject with its own 4xx.
    let effectiveParams = params
    if (!isResponses && (params.serverTools?.length ?? 0) > 0) {
      const { serverTools: _dropped, ...rest } = params
      effectiveParams = rest
      logger.warn(
        'xAI server tools dropped: web search is only served on api.x.ai and this base URL is not xAI’s own host',
        { baseUrl: this.baseUrl, droppedTools: params.serverTools?.map((tool) => tool.type) },
      )
    }

    const body = isResponses
      ? buildResponsesBody(params, model, maxTokens, useStream)
      : this.buildChatCompletionsBody(effectiveParams, model, maxTokens, useStream)
    const path = isResponses ? '/v1/responses' : '/v1/chat/completions'

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `user`, which is the stable per-account abuse-attribution value.
    const requestId = params.requestId ?? randomUUID()
    const call: XaiCallContext = {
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

    // The response's combined server-side tool count is only metered when the
    // request actually carried a server tool. On this bond a server tool rides
    // the Responses transport only, where metering comes from the vendor's
    // per-tool usage report; the chat-completions path receives the stripped
    // params above (no tools), so there is nothing to meter.
    const hasServerTools = (effectiveParams.serverTools?.length ?? 0) > 0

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
        // while awaiting the headers. A raw `TypeError: fetch failed` /
        // `TimeoutError` escaping this generator carries no `errorKey`, so the
        // caller's error classification never fires for that whole phase —
        // answer with the sanitized event every other failure of this method
        // yields.
        if (params.signal?.aborted) throw error
        logger.error('xAI request failed before a response arrived', { error })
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
          // The CALLER's cancellation still ends the request with their own
          // error; this bond's own default timeout is a deadline, not a
          // cancellation, and only loses the reason — the body counts as read
          // (a native body is disturbed even when its pending read rejects, so
          // the terminal error path must not call text() a second time) and
          // the retry policy goes on (the same guard the moonshot bond
          // applies).
          if (params.signal?.aborted) throw params.signal.reason
          rejectedBody = ''
          if (signal.aborted) break
          logger.debug('xAI rejected response body could not be read', { error })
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
          logger.warn('xAI API rate limited, retrying', {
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
          // Falling through to the error path below instead would answer a
          // CANCELLED request with the DISCARDED response's message — "AI rate
          // limit exceeded. Please try again shortly." Only the caller's signal
          // is rethrown: this bond's own 5-minute default timeout is a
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
      // once, so reuse that text instead of asking the response again. Any
      // other terminal error body is read here — guarded, because the status is
      // already known and an unreadable detail (a connection reset while the
      // error document streams) may only downgrade the message; it must never
      // escape this generator as a raw `TypeError: terminated`, which carries
      // no `errorKey` and so defeats the caller's error classification.
      let errorBody = ''
      if (rejectedBody !== undefined) {
        errorBody = rejectedBody
      } else {
        try {
          errorBody = await response!.text()
        } catch (error) {
          logger.warn('xAI API error body could not be read', {
            status: response!.status,
            error,
          })
        }
      }
      let detail = `HTTP ${response!.status}`
      try {
        // xAI uses BOTH shapes: OpenAI-style { error: { message } } and its own
        // { code, error: "<string>" } (e.g. invalid_image) — reading only
        // error.message left detail as a bare "HTTP 400" for the latter.
        const parsed = JSON.parse(errorBody) as {
          code?: string
          error?: string | { message?: string }
        }
        if (typeof parsed.error === 'string' && parsed.error) {
          detail = parsed.code ? `${parsed.code}: ${parsed.error}` : parsed.error
        } else if (typeof parsed.error === 'object' && parsed.error?.message) {
          detail = parsed.error.message
        }
      } catch (_error) {
        // errorBody is not valid JSON; use the raw text as the detail string instead
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      logger.error('xAI API error', { status: response!.status, detail, errorBody })
      const clientMessage =
        response!.status === 429
          ? 'AI rate limit exceeded. Please try again shortly.'
          : response!.status === 401
            ? 'AI service configuration error.'
            : response!.status === 400 &&
                /prompt is too long|too many tokens|token.*limit|context.*length/i.test(detail)
              ? "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
              : response!.status === 400 &&
                  /invalid_image|image dimensions|image.*too small/i.test(detail)
                ? // xAI rejects images below 8px/side or 512 total pixels; the
                  // generic 400 text hid that the ATTACHMENT was the cause.
                  'An attached image was rejected by the AI provider (too small or invalid). Remove or replace the attachment and try again.'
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
        logger.error('xAI API returned a non-JSON success body', {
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
        ? parseResponsesNonStreaming(data, model)
        : this.parseNonStreamingResponse(data, hasServerTools)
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
    // i18n and the caller's error classification never fire. The CALLER's own
    // abort is the one exception: it is the caller's act, and rethrowing its
    // reason is what every abort-aware consumer expects.
    try {
      yield* isResponses
        ? parseResponsesStream(response!, model, call.meta, params.endUserId)
        : this.parseStreamingResponse(response!, call, params.signal, hasServerTools)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('xAI stream body died mid-response', { error })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
    }
  }

  /**
   * Build the request body for `POST /v1/chat/completions`.
   *
   * This endpoint takes NO server tools: xAI's chat completions rejects every
   * server-tool marker type with its own 4xx (verified live 2026-12-06 —
   * `web_search` -> 422 "unknown variant `web_search`, expected `function` or
   * `live_search`"; the retired `live_search` shape -> 410 "Live search is
   * deprecated. Please switch to the Agent Tools API"). Server tools ride the
   * Responses transport only (see `useResponsesPath` and `responses.ts`), so
   * this builder maps function tools only — a marker can never reach the wire
   * here, not even on a compatible proxy that might tolerate one.
   *
   * @param params - The caller's chat parameters (server tools already stripped).
   * @param model - The resolved model id.
   * @param maxTokens - The resolved output-token limit.
   * @param useStream - Whether to request an SSE stream.
   * @returns The JSON request body.
   */
  private buildChatCompletionsBody(
    params: ChatParams,
    model: string,
    maxTokens: number,
    useStream: boolean,
  ): Record<string, unknown> {
    const messages = this.formatMessages(params.messages, params.system)

    const body: Record<string, unknown> = {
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

    const functions = params.tools?.length ? this.formatTools(params.tools) : []
    if (functions.length > 0) {
      body.tools = functions
      if (params.toolChoice === 'required') {
        body.tool_choice = 'required'
      } else if (typeof params.toolChoice === 'object' && params.toolChoice?.type === 'tool') {
        body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
      }
    }

    if (params.thinking) {
      // Prefer the caller-resolved native value (from the model catalog, e.g.
      // low | medium | high | xhigh on grok-4.7); fall back to the budget threshold.
      body.reasoning_effort = params.thinking.effort ?? budgetToEffort(params.thinking.budgetTokens)
    } else if (params.temperature !== undefined) {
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
   * @returns The formatted messages array for the xAI API.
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
          case 'document':
          case 'audio':
          case 'video':
            // xAI's chat API takes none of these natively. A visible text
            // placeholder (the sibling openai bond's wording) tells the model
            // an attachment existed instead of silently dropping it.
            parts.push({
              type: 'text',
              text: `[${block.type[0].toUpperCase()}${block.type.slice(1)} attachment (${block.mediaType}) — not supported by this provider]`,
            })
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
   * @returns The formatted tools array for the xAI API.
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
   * @param meterServerTools - Whether the request asked for a server tool; only
   * then is the response's server-side tool count reported.
   * @yields {ChatEvent} Chat events parsed from the response.
   */
  private *parseNonStreamingResponse(
    data: Record<string, unknown>,
    meterServerTools: boolean,
  ): Iterable<ChatEvent> {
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
              // API returned unparseable arguments JSON; fall back to empty object so tool_use is still emitted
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
          /** Combined server-side tool invocation count (web_search etc.). */
          num_server_side_tools_used?: number
        }
      | undefined
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0
    // xAI reports server-side tool invocations (web_search etc.) as a combined
    // count in `usage.num_server_side_tools_used` — the provider bills each
    // invocation on top of tokens (https://docs.grok.com/developers/
    // cost-tracking). No per-tool split exists to report.
    const serverSideToolsUsed = usage?.num_server_side_tools_used
    yield {
      type: 'done',
      usage: {
        // Report uncached input + cached separately (Anthropic semantics) so the
        // consumer's context/cost math doesn't double-count the cached subset.
        inputTokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached),
        ...outputUsage(
          usage?.completion_tokens ?? 0,
          usage?.completion_tokens_details?.reasoning_tokens,
        ),
        cacheReadInputTokens: cached,
        ...(meterServerTools && typeof serverSideToolsUsed === 'number' && serverSideToolsUsed > 0
          ? { webSearchRequests: serverSideToolsUsed }
          : {}),
      },
    }
  }

  /**
   * Parses a streaming SSE response from the xAI API (OpenAI-compatible format),
   * yielding `ChatEvent` objects as they arrive.
   *
   * @param response - The fetch Response with an SSE body stream.
   * @param call - The call context for identity checks and reporting.
   * @param callerSignal - The CALLER's abort signal, when one was passed. Only
   * its abort propagates as a throw; this bond's own default timeout is a
   * deadline and answers with the sanitized error event instead.
   * @param meterServerTools - Whether the request asked for a server tool; only
   * then is the response's server-side tool count reported.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: XaiCallContext,
    callerSignal?: AbortSignal,
    meterServerTools?: boolean,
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
    const state: XaiStreamState = { inputTokens: 0, completionTokens: 0, cachedTokens: 0 }

    // Track pending tool calls (accumulated across deltas). `started` guards the
    // one-shot tool_use_start emission once the id + name are first known.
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
            // Accumulated args are not valid JSON (e.g. partial stream); fall back to empty object
          }
          yield { type: 'tool_use', id: pending.id, name: pending.name, input }
        }
        pendingTools.clear()
      }
    } finally {
      // Cancel the body whenever this generator stops before the stream is
      // exhausted — a mid-stream error event or a consumer that stops
      // iterating. A live-but-unread body holds its connection out of the pool
      // until GC reclaims it — the same strand the retry loop's body read
      // fixes for discarded 429s. Cancel is a no-op on an exhausted stream,
      // and best-effort overall: a body already destroyed by a caller abort or
      // a connection reset must not turn cleanup into a secondary failure.
      try {
        await reader.cancel()
      } catch (_error) {
        // Best-effort release only — the body may already be destroyed, or the
        // transport may not expose cancel; the lock release below still runs.
      }
      reader.releaseLock()
    }

    yield {
      type: 'done',
      usage: {
        inputTokens: Math.max(0, state.inputTokens - state.cachedTokens),
        ...outputUsage(state.completionTokens, state.reasoningOutputTokens),
        cacheReadInputTokens: state.cachedTokens,
        // See parseNonStreamingResponse: the provider's combined server-side
        // tool count, metered only when the request asked for a server tool.
        ...(meterServerTools &&
        typeof state.serverSideToolsUsed === 'number' &&
        state.serverSideToolsUsed > 0
          ? { webSearchRequests: state.serverSideToolsUsed }
          : {}),
      },
      provider: call.meta,
    }
  }

  /**
   * Processes an array of SSE lines from the xAI streaming response, yielding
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
    state: XaiStreamState,
    call: XaiCallContext,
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
          logger.error('xAI streaming error event', {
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
              /** Combined server-side tool invocation count (web_search etc.). */
              num_server_side_tools_used?: number
            }
          | undefined
        if (usage) {
          const reasoning = usage.completion_tokens_details?.reasoning_tokens
          if (typeof reasoning === 'number') state.reasoningOutputTokens = reasoning
          if (usage.prompt_tokens) state.inputTokens = usage.prompt_tokens
          if (usage.completion_tokens) state.completionTokens = usage.completion_tokens
          if (usage.prompt_tokens_details?.cached_tokens)
            state.cachedTokens = usage.prompt_tokens_details.cached_tokens
          if (typeof usage.num_server_side_tools_used === 'number') {
            state.serverSideToolsUsed = usage.num_server_side_tools_used
          }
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
            // arguments finish streaming, so the client shows activity immediately.
            if (!pending.started && pending.id && pending.name) {
              pending.started = true
              yield { type: 'tool_use_start', id: pending.id, name: pending.name }
            }
            if (fn?.arguments) {
              const chunk = fn.arguments as string
              pending.args += chunk
              // Emit the chunk's char count as real progress (drives the live
              // token counter; re-arms the stream timeout) rather than a silent
              // keep_alive — fixes the dead loading indicator during long writes.
              // Just the count, not the content (the consumer coalesces these).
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
              // Accumulated args are not valid JSON (e.g. partial stream); fall back to empty object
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
 * Creates an xAI Grok AI provider instance.
 *
 * @param config - xAI-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by the xAI Chat Completions API.
 */
export function createProvider(config?: XaiConfig): AIProvider {
  return new XaiAIProvider(config)
}
