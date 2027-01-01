/**
 * Zhipu GLM implementation of AIProvider.
 *
 * Uses the Zhipu API (OpenAI-compatible) for streaming chat completions with tool use.
 *
 * Server tools (`params.serverTools`, e.g. web_search) are translated to
 * Zhipu's native nested schema (`{ type: 'web_search', web_search: { enable:
 * true } }` — the vendor only searches with its own `enable` switch on);
 * on hosts that only serve the open weights (`supportsServerTools: false`,
 * e.g. DeepInfra) they are dropped rather than forwarded, since any server
 * tool entry fails the whole request there.
 *
 * Zhipu's `web_search` is retrieval before generation, not a tool the model
 * calls: it searches only with `web_search: { enable: true }`, on a
 * NON-streaming request, with NO function tools present (verified live
 * 2026-09-25 and again 2026-12-06 — otherwise the request succeeds without
 * searching). When it does search, the response carries a `web_search`
 * results array — but only with `search_result: true` in the tool config
 * (verified live 2026-12-06: without it the search still runs and the answer
 * cites injected references, yet the response carries no array to report), and
 * each such response is reported as one billed search
 * (`TokenUsage.webSearchRequests`).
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

import type { ZhipuConfig } from './types.js'

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface ZhipuCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable token usage counters shared across SSE line-processing calls. */
interface ZhipuStreamState {
  inputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheReadTokens: number
  /** Whether a chunk carried `web_search` results (one billed search). */
  searched: boolean
}

/**
 * Whether a response or chunk carries web search results — Zhipu bills each
 * search-grounded response as one use.
 *
 * @param payload - A parsed response body or stream chunk.
 * @returns True when a non-empty `web_search` array is present.
 */
function carriesSearchResults(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.web_search) && payload.web_search.length > 0
}

/**
 * Fallback: map thinking budget tokens to a Zhipu reasoning_effort level when
 * the caller didn't resolve a native value from the model catalog. Note
 * `reasoning_effort` is only honored on glm-5.2+ (glm-5.2 takes minimal | none |
 * low | medium | high | xhigh | max, where low/medium coerce to high and xhigh
 * to max; glm-5.3+ narrows this to low | high | max and can no longer disable
 * reasoning at all — both accept the `'high'`/`'low'` this returns) —
 * callers should prefer passing `thinking.effort`; older GLM models only
 * support thinking on/off and should not receive a thinking param at all.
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

/**
 * Zhipu's documented balance, usage, and spend quota errors on HTTP 429
 * (https://docs.z.ai/api-reference/api-code), distinct from ordinary 1302/1305
 * rate/overload responses. Time-bounded retries cannot restore the quota.
 */
const QUOTA_EXHAUSTED_CODES = new Set([
  '1113',
  '1308',
  '1310',
  '1316',
  '1317',
  '1318',
  '1319',
  '1320',
  '1321',
])

/** Whether this is a documented account quota failure on its documented status. */
function isQuotaExhausted(status: number, error: { type?: string } | undefined): boolean {
  return status === 429 && error?.type !== undefined && QUOTA_EXHAUSTED_CODES.has(error.type)
}

/**
 * Zhipu GLM AI provider that implements the `AIProvider` interface
 * using Zhipu's OpenAI-compatible Chat Completions API with support
 * for streaming, tool use, and reasoning.
 */
class ZhipuAIProvider implements AIProvider {
  readonly name = 'zhipu'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private completionsPath: string
  private modelMap: Record<string, string>
  private supportsServerTools: boolean
  private onRateLimit?: AiRateLimitCallback

  constructor(config: ZhipuConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.ZHIPU_API_KEY ?? ''
    this.defaultModel = config.defaultModel ?? 'glm-5.4'
    this.maxTokens = config.maxTokens ?? 4096
    this.baseUrl = config.baseUrl ?? process.env.ZHIPU_BASE_URL ?? 'https://api.z.ai/api/paas'
    this.completionsPath =
      config.completionsPath ?? process.env.ZHIPU_COMPLETIONS_PATH ?? '/v4/chat/completions'
    this.modelMap = config.modelMap ?? {}
    this.supportsServerTools = config.supportsServerTools ?? true
    this.onRateLimit = config.onRateLimit

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time.
    if (!this.apiKey) {
      throw new Error(
        'ZHIPU_API_KEY is not set. Add it to your environment to use the Zhipu GLM AI provider.',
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

    const messages = this.formatMessages(params.messages, params.system)

    const body: Record<string, unknown> = {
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

    // Tools: merge custom tools (function format) and server tools.
    // Server tools are translated to Zhipu's NATIVE schema — the caller-facing
    // `{ type, name }` marker is not valid on the Zhipu API (a bare
    // `{ type: 'web_search', name: 'web_search' }` entry is a 400,
    // "tools[1].web_search can not be null": Zhipu requires the tool's config
    // nested under a key matching the type, e.g. `web_search: {}`). On hosts
    // without server tools (supportsServerTools: false — OpenAI-compat
    // re-hosts of the open weights) they are dropped entirely, because ANY
    // web_search entry fails the whole request there.
    const functions = params.tools?.length ? this.formatTools(params.tools) : []
    const serverTools = this.supportsServerTools
      ? (params.serverTools ?? []).map((st) => this.formatServerTool(st))
      : []
    const allTools = [...functions, ...serverTools]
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

    if (params.thinking) {
      // Prefer the caller-resolved native value (minimal | high | max on
      // glm-5.2, from the model catalog); fall back to the budget threshold.
      body.reasoning_effort = params.thinking.effort ?? budgetToEffort(params.thinking.budgetTokens)
    } else if (params.temperature !== undefined) {
      body.temperature = params.temperature
    }

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `user`, which is the stable per-account abuse-attribution value.
    const requestId = params.requestId ?? randomUUID()
    const call: ZhipuCallContext = {
      meta: { requestId, endpoint: `${this.baseUrl}${this.completionsPath}` },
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
        response = await fetch(`${this.baseUrl}${this.completionsPath}`, {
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
        logger.error('Zhipu request failed before a response arrived', { error })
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
          logger.warn('Zhipu rejected response body could not be read', { error })
        }
        const upstreamError = parseUpstreamError(rejectedBody)
        // An exhausted balance or usage quota does not recover during this
        // bounded budget, so fail at once instead of burning the retries.
        const quotaExhausted = isQuotaExhausted(response.status, upstreamError)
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
          logger.warn(
            quotaExhausted
              ? 'Zhipu account balance exhausted, retrying until recharged'
              : 'Zhipu API rate limited, retrying',
            {
              status: response.status,
              attempt: attempt + 1,
              delayMs,
              ...(upstreamError ? { upstreamError } : {}),
            },
          )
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
        // JSON.parse failed — fall back to the raw errorBody string; ignoring parse error is safe here
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      if (rejectedBodyReadError) {
        detail = `${detail}; response body read failed: ${rejectedBodyReadError}`
      }
      logger.error('Zhipu API error', { status: response!.status, detail, errorBody })
      const clientMessage = isQuotaExhausted(response!.status, parseUpstreamError(errorBody))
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
        logger.error('Zhipu API returned a non-JSON success body', {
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
      yield* this.parseNonStreamingResponse(data)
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
      yield* this.parseStreamingResponse(response!, call)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('Zhipu stream body died mid-response', { error })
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
   * @returns The formatted messages array for the Zhipu API.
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
          default: {
            // document, audio, video — Zhipu's chat endpoint takes none of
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
   * Converts a caller-facing `ServerTool` marker into Zhipu's native tool
   * schema. Zhipu requires the tool's configuration object nested under a key
   * matching its type (`{ type: 'web_search', web_search: { ... } }`) — the
   * abstract `{ type, name }` marker alone is rejected with HTTP 400
   * `"tools[N].web_search can not be null"`. Any provider-specific extra
   * fields on the marker (search_engine, search_recency_filter, …) become the
   * nested config.
   *
   * Two switches default ON, because the vendor silently does nothing without
   * them: Zhipu only searches when its own switch is on — `web_search: {
   * enable: true }` (a config without `enable` reads as search-off, the
   * request "succeeds" without ever searching) — and, verified live
   * 2026-12-06 on glm-5.3-flash, it only RETURNS the results array this bond
   * meters from with `search_result: true` (without it the search still runs
   * — the answer cites injected references, prompt_tokens ~3.7k for a one-line
   * prompt — but the response carries no `web_search` array, so every billed
   * search would go unmetered; the array comes back exactly as the vendor's
   * web-search doc describes with the switch on). A caller that passed its own
   * `enable` or `search_result` (on or off) is honoured verbatim.
   *
   * @param st - The abstract server tool marker from ChatParams.
   * @returns The Zhipu-native tool object.
   */
  private formatServerTool(st: ServerTool): Record<string, unknown> {
    const { type, name: _name, ...rest } = st
    const config = { enable: true, search_result: true, ...rest }
    return { type, [type]: config }
  }

  /**
   * Converts internal `AITool` definitions to the OpenAI function calling format.
   *
   * @param tools - The AI tool definitions to format.
   * @returns The formatted tools array for the Zhipu API.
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
              // JSON.parse failed — fall back to empty object; invalid arguments are non-fatal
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
        ...(carriesSearchResults(data) ? { webSearchRequests: 1 } : {}),
      },
    }
  }

  /**
   * Parses a streaming SSE response from the Zhipu API (OpenAI-compatible format),
   * yielding `ChatEvent` objects as they arrive.
   *
   * @param response - The fetch Response with an SSE body stream.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: ZhipuCallContext,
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
    const state: ZhipuStreamState = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      searched: false,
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
            // JSON.parse failed — fall back to empty object; unparseable args are non-fatal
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
        ...(state.searched ? { webSearchRequests: 1 } : {}),
      },
      provider: call.meta,
    }
  }

  /**
   * Processes an array of SSE lines from the Zhipu streaming response, yielding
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
    state: ZhipuStreamState,
    call: ZhipuCallContext,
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
          logger.error('Zhipu streaming error event', {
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

        if (carriesSearchResults(event)) state.searched = true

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
              // JSON.parse failed — fall back to empty object; unparseable args are non-fatal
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
 * Creates a Zhipu GLM AI provider instance.
 *
 * @param config - Zhipu-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by the Zhipu Chat Completions API.
 */
export function createProvider(config?: ZhipuConfig): AIProvider {
  return new ZhipuAIProvider(config)
}
