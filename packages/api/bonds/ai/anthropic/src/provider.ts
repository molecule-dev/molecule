/**
 * Anthropic Claude implementation of AIProvider.
 *
 * Talks to the Anthropic Messages API (`POST {baseUrl}/v1/messages`) directly
 * over `fetch` — no `@anthropic-ai/sdk` dependency — parsing the SSE stream
 * into `ChatEvent`s (text, thinking, tool use, usage snapshots, done).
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

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { toAnthropicToolId } from './tool-ids.js'
import type { AnthropicConfig } from './types.js'

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface AnthropicCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable state shared across SSE line-processing calls for the Anthropic streaming parser. */
interface AnthropicStreamState {
  inputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  /** Speed tier the provider reported for this request (fast-mode metering). */
  speed: 'standard' | 'fast' | null
  /** Web searches the provider REPORTED (`usage.server_tool_use`), once reported. */
  webSearchRequests: number | null
  /** `web_search` server-tool calls seen in the stream — the count until one is reported. */
  webSearchBlocks: number
  pendingTool: { id: string; name: string; inputJson: string } | null
  pendingThinking: string | null
}

/**
 * Builds a `TokenUsage` from the stream state's provider-reported counters —
 * shared by the mid-stream `usage` snapshots and the terminal `done` event so
 * the two can never diverge.
 *
 * @param state - The streaming parser state.
 * @returns The usage counters accumulated so far.
 */
function snapshotUsage(state: AnthropicStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.reasoningOutputTokens !== undefined
      ? { reasoningOutputTokens: state.reasoningOutputTokens }
      : {}),
    ...(state.cacheCreationInputTokens
      ? { cacheCreationInputTokens: state.cacheCreationInputTokens }
      : {}),
    ...(state.cacheReadInputTokens ? { cacheReadInputTokens: state.cacheReadInputTokens } : {}),
    ...(state.speed ? { speed: state.speed } : {}),
    ...webSearchUsage(state.webSearchRequests ?? state.webSearchBlocks),
  }
}

/**
 * The `webSearchRequests` part of a `TokenUsage`: the count when searches ran,
 * nothing otherwise.
 *
 * @param count - Web searches billed for the request.
 * @returns A spreadable partial.
 */
function webSearchUsage(count: number | null | undefined): Pick<TokenUsage, 'webSearchRequests'> {
  return count ? { webSearchRequests: count } : {}
}

/** Anthropic's server-tool usage counters (`usage.server_tool_use`). */
interface ServerToolUse {
  web_search_requests?: number | null
}

/**
 * Narrows the provider-reported speed tier to the TokenUsage union.
 *
 * The wire field varies: fast-mode docs name `usage.speed`, while the live API
 * reports `usage.service_tier` ("standard" observed on streaming
 * `message_start`, verified 2026-07-31) — read both, `speed` first.
 *
 * @param usage - The raw Anthropic usage object.
 * @returns The narrowed speed, or null when absent/unrecognized.
 */
function parseSpeed(
  usage: { speed?: unknown; service_tier?: unknown } | undefined,
): 'standard' | 'fast' | null {
  const raw = usage?.speed ?? usage?.service_tier
  return raw === 'fast' || raw === 'standard' ? raw : null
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
 * Anthropic Claude AI provider that implements the `AIProvider` interface
 * using Anthropic's Messages API with support for streaming, tool use,
 * and system prompts.
 */
class AnthropicAIProvider implements AIProvider {
  readonly name = 'anthropic'
  private apiKey: string
  private defaultModel: string
  private maxTokens: number
  private baseUrl: string
  private onRateLimit?: AiRateLimitCallback

  constructor(config: AnthropicConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY ?? ''
    // The current Opus in the ai-models catalog: a caller that names no model
    // gets the newest generation. Moved with each Opus supersession (opus-5 →
    // opus-5-5 on 2026-09-23, opus-5-5 → opus-5-6 on 2026-12-21), here and in
    // every port's own default.
    this.defaultModel = config.defaultModel ?? 'claude-opus-5-6'
    this.maxTokens = config.maxTokens ?? 4096
    this.baseUrl = config.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com'
    this.onRateLimit = config.onRateLimit

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use (see index.ts), so this surfaces the moment the provider is actually
    // used, not at bond/module-load time. A key is required only for the
    // official endpoint — a custom baseUrl may target a keyless self-hosted /
    // local server, where the auth header is omitted below.
    const usingCustomEndpoint = Boolean(config.baseUrl ?? process.env.ANTHROPIC_BASE_URL)
    if (!this.apiKey && !usingCustomEndpoint) {
      throw new Error(
        'ANTHROPIC_API_KEY is not set. Add it to your environment to use the Anthropic Claude AI provider.',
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

    const formattedMessages = this.formatMessages(params.messages)

    const body: Record<string, unknown> = {
      // BYO / provider-native tunables (top_k, top_p, …). Spread FIRST so the
      // structural fields below always win and cannot be broken.
      ...(params.extraBody ?? {}),
      model,
      max_tokens: maxTokens,
      messages: formattedMessages,
    }

    // Enable automatic prompt caching at the request level. The API places
    // the cache breakpoint on the last cacheable block and advances it as the
    // conversation grows — no manual breakpoint management needed for messages.
    // Explicit breakpoints on system + tools below provide additional stable
    // cache points (tools/system rarely change, so they cache independently).
    if (params.cacheControl) {
      body.cache_control = params.cacheControl
    }

    const system = this.formatSystemPrompt(params.messages, params.system)
    if (system) {
      if (params.cacheControl) {
        body.system = [{ type: 'text', text: system, cache_control: params.cacheControl }]
      } else {
        body.system = system
      }
    }
    // Merge custom tools (with input_schema) and server tools (provider-native, e.g. web_search)
    const customTools = params.tools?.length ? this.formatTools(params.tools) : []
    const serverTools = (params.serverTools ?? []).map((st) => ({ ...st }))
    const allTools = [...customTools, ...serverTools]
    if (allTools.length > 0) {
      if (params.cacheControl) {
        // Place cache breakpoint on the last tool so tools + system are cached together
        allTools[allTools.length - 1] = {
          ...allTools[allTools.length - 1],
          cache_control: params.cacheControl,
        }
      }
      body.tools = allTools
      if (params.toolChoice === 'required') {
        body.tool_choice = { type: 'any' }
      } else if (typeof params.toolChoice === 'object' && params.toolChoice?.type === 'tool') {
        body.tool_choice = { type: 'tool', name: params.toolChoice.name }
      }
    }
    body.stream = params.stream !== false

    // Abuse attribution (see ChatParams.endUserId). Anthropic scopes enforcement
    // by `metadata.user_id`, so sending it means an abusive tenant can be actioned
    // individually instead of the organization's key — which serves every tenant.
    // The value is the caller's opaque hash; this bond never derives or logs it.
    if (params.endUserId) body.metadata = { user_id: params.endUserId }

    // Fast mode (research preview): `speed: "fast"` as a top-level body param +
    // the fast-mode beta flag (added to the anthropic-beta header below). The
    // response's `usage.speed` reports what actually ran and is passed through
    // to TokenUsage.speed so metering prices the served tier. NOTE: switching
    // speed invalidates the prompt cache, so callers should keep speed stable
    // within a conversation.
    if (params.speed === 'fast') body.speed = 'fast'

    // Thinking requires temperature=1 (default); skip any explicit temperature override.
    //
    // Two thinking paths, keyed off the caller-resolved native effort value:
    // - `effort` present (Fable 5, Opus 4.8/4.6, Sonnet 5 / 4.6, per the model
    //   catalog): adaptive thinking + output_config.effort. Manual
    //   `budget_tokens` is REJECTED with a 400 on Fable 5 / Opus 4.8 / Sonnet 5
    //   and deprecated on the 4.6 family, so this path is load-bearing.
    //   Adaptive thinking auto-enables interleaved thinking — no beta header.
    // - `effort` absent (Claude Haiku 4.5 and older models): legacy manual
    //   extended thinking with `budget_tokens` + the interleaved-thinking beta.
    const nativeEffort = params.thinking?.effort
    if (params.thinking && nativeEffort) {
      body.thinking = { type: 'adaptive' }
      body.output_config = { effort: nativeEffort }
    } else if (params.thinking) {
      body.thinking = { type: 'enabled', budget_tokens: params.thinking.budgetTokens }
    } else if (params.temperature !== undefined) {
      body.temperature = params.temperature
    }

    // Per-call correlation (see ChatParams.requestId): a header rather than the
    // body's `metadata.user_id`, which is the stable per-account
    // abuse-attribution value. Anthropic's `request-id` header comes back with
    // the response and is recorded as the trace id.
    const requestId = params.requestId ?? randomUUID()
    const call: AnthropicCallContext = {
      meta: { requestId, endpoint: `${this.baseUrl}/v1/messages` },
      endUserId: params.endUserId,
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // Omitted for a keyless custom endpoint (a self-hosted / local server).
      ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
      'anthropic-version': '2023-06-01',
      'X-Mol-Request-Id': requestId,
    }
    // Build anthropic-beta header — features that require beta flags.
    // Prompt caching is GA (no longer needs a beta flag). Interleaved thinking
    // needs its beta flag only on the legacy budget_tokens path — adaptive
    // thinking interleaves automatically.
    const betaFeatures: string[] = []
    if (params.thinking && !nativeEffort) betaFeatures.push('interleaved-thinking-2025-05-14')
    if (params.speed === 'fast') betaFeatures.push('fast-mode-2026-02-01')
    if (betaFeatures.length > 0) {
      headers['anthropic-beta'] = betaFeatures.join(',')
    }

    // Default timeout of 5 minutes to prevent hung connections.
    // Caller can override via params.signal for custom timeouts.
    const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
    const signal = params.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)

    // Retry with exponential backoff for rate limits (429) and overloaded (529/503)
    const MAX_RETRIES = 3
    let response: Response | null = null
    // The rejected body already read by the retry loop, when this attempt ended
    // on a 429/529/503: a body reads only once, so the error path below must
    // reuse it instead of calling `text()` a second time (which throws).
    let rejectedBody: string | undefined
    // The bounded name/message when that single body read was interrupted.
    let rejectedBodyReadError: string | undefined
    // Set when THIS attempt's response body was cancelled as retry bookkeeping:
    // the body is then disturbed, so reading it (`text()`) throws "Body is
    // unusable" — the error path below must not try. Reached when the caller's
    // signal aborts during the backoff sleep, which breaks out of this loop
    // with the cancelled response still in `response`.
    let releasedBody = false
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        response = await fetch(`${this.baseUrl}/v1/messages`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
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
        logger.error('Anthropic request failed before a response arrived', { error })
        yield {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        }
        return
      }
      releasedBody = false
      rejectedBody = undefined
      rejectedBodyReadError = undefined

      if (response.status === 429 || response.status === 529 || response.status === 503) {
        // Read the body ONCE instead of cancelling it: consuming it also
        // releases the connection (the pool takes a socket back only when the
        // body is consumed or cancelled), and only the body says what the
        // upstream refused the request for.
        try {
          rejectedBody = await response.text()
        } catch (error) {
          // Caller cancellation still ends the request; any other read failure
          // only loses the reason, so the body counts as released and the
          // retry policy goes on (the same guard the moonshot bond applies).
          if (params.signal?.aborted) throw params.signal.reason
          // A native body is disturbed even when its pending read rejects.
          // Cache an empty detail before the deadline exit so the terminal
          // error path cannot call text() a second time.
          rejectedBody = ''
          rejectedBodyReadError = formatBodyReadError(error)
          if (signal.aborted) break
          logger.warn('Anthropic rejected response body could not be read', { error })
        }
        const upstreamError = parseUpstreamError(rejectedBody)
        const willRetry = attempt < MAX_RETRIES
        // Use Retry-After header if provided, otherwise exponential backoff.
        // Retry-After is equally-valid as delta-seconds ('30') or an
        // HTTP-date ('Wed, 21 Oct ... GMT'); parseInt on the date form
        // yields NaN, which previously produced setTimeout(resolve, NaN) —
        // fires ~immediately, degrading the backoff to rapid-fire retries
        // against an already rate-limiting API. Guard the parse and fall
        // back to exponential backoff for any non-finite/negative value.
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
          // The rejected response's body was already read above, releasing its
          // connection; this flag only keeps the error path from trying to
          // read it a second time (a body reads only once).
          releasedBody = true
          logger.warn('Anthropic API rate limited, retrying', {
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
            // body release two statements up (`await response.body?.cancel()`)
            // is an await point between the 429 arriving and this sleep. The
            // liquid-d1 retry sleep carries the same pre-check.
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
      // A body this call cancelled for the retry is disturbed — reading it
      // throws "Body is unusable" and would replace the sanitized error event
      // with a raw TypeError that reads as a crash, not an API answer (the
      // only way a cancelled body is still `response` here is the caller's
      // signal aborting during the backoff sleep). A body that dies MID-READ
      // (a connection reset while the error document streams) fails the same
      // way, so the read is guarded too: the status is already known, and an
      // unreadable detail can only downgrade the message — it must never
      // escape this generator as a raw `TypeError: terminated`, which carries
      // no `errorKey` and so defeats the caller's error classification.
      let errorBody = ''
      if (rejectedBody !== undefined) {
        // A 429/529/503 body was already read by the retry loop; a body reads
        // only once, so reuse the text instead of asking the response again.
        errorBody = rejectedBody
      } else if (!releasedBody) {
        try {
          errorBody = await response!.text()
        } catch (error) {
          logger.warn('Anthropic API error body could not be read', {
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
        // Best-effort: if the error body isn't valid JSON, use it as plain text
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      if (rejectedBodyReadError) {
        detail = `${detail}; response body read failed: ${rejectedBodyReadError}`
      }
      // Log full detail server-side for debugging
      logger.error('Anthropic API error', { status: response!.status, detail })
      // Return sanitized but actionable error to client
      const clientMessage =
        response!.status === 429
          ? 'AI rate limit exceeded. Please try again shortly.'
          : response!.status === 401
            ? 'AI service configuration error.'
            : response!.status === 400 &&
                /prompt is too long|too many tokens|token.*limit|context.*length/i.test(detail)
              ? "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
              : response!.status === 400 && /credit balance|billing/i.test(detail)
                ? // An exhausted account is a platform billing condition, not a
                  // request problem — it must not read as "invalid request"
                  // (2026-10-10: an out-of-credit key made the dispatch gate
                  // report every Anthropic model as a bad request).
                  'AI service is unavailable — provider credit balance too low.'
                : response!.status === 400
                  ? // A permanently-invalid request (bad param, e.g. temperature on a
                    // model that rejects sampling params, a malformed tool schema)
                    // is NOT retryable — distinguish it from the generic fallback so
                    // a caller (or an executor retrying blindly) doesn't loop on a
                    // request that can never succeed.
                    'AI request was invalid — check the model and request parameters.'
                  : response!.status === 529 || response!.status === 503
                    ? 'AI service is temporarily overloaded. Please try again in a moment.'
                    : 'AI service error. Please try again.'
      yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
      return
    }

    if (params.stream === false) {
      // Non-streaming: parse full response. A 2xx body that is not JSON (a
      // proxy/WAF interstitial, a captive portal) must yield the error event
      // like every other failure — a raw SyntaxError thrown out of this
      // generator carries no errorKey and surfaces as a crash, not an API
      // error the caller can classify.
      let data: Record<string, unknown>
      try {
        data = (await response!.json()) as Record<string, unknown>
      } catch (error) {
        logger.error('Anthropic API returned a non-JSON success body', {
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

    // Streaming: parse SSE events. A body that dies MID-STREAM (a connection
    // reset, a proxy cut, the transport's own timeout firing) rejects
    // `reader.read()` and the raw TypeError/DOMException would escape this
    // generator — no `errorKey`, so i18n and the caller's error classification
    // never fire, and the consumer sees a crash where every other failure of
    // this method yields the sanitized error event (the same contract the
    // HTTP-level path and the mid-stream SSE `error` path keep). The CALLER's
    // own abort is the one exception: it is the caller's act, and rethrowing
    // its reason is what every abort-aware consumer expects.
    // Anthropic's own trace handle for this request, alongside the `id` of the
    // message it produces (recorded by the parser).
    const traceId =
      response!.headers.get('request-id') ?? response!.headers.get('x-request-id') ?? undefined
    if (traceId) call.meta.traceId = traceId

    try {
      yield* this.parseStreamingResponse(response!, call)
    } catch (error) {
      if (params.signal?.aborted) throw error
      logger.error('Anthropic stream body died mid-response', { error })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
    }
  }

  /**
   * Builds the top-level `system` prompt. The `system` parameter comes first;
   * a `role: 'system'` message in `messages` is then folded in, in conversation
   * order, joined with a blank line — Anthropic's API takes no inline system
   * message, so folding is the only way the instruction reaches the model.
   * A string contributes itself and content blocks contribute their text
   * parts; non-text blocks are skipped there (a system prompt is text only).
   *
   * @param messages - The conversation.
   * @param system - The caller's system prompt, when set.
   * @returns The system prompt to send, or undefined when there is none.
   */
  private formatSystemPrompt(messages: ChatMessage[], system?: string): string | undefined {
    const parts: string[] = []
    if (system) parts.push(system)
    for (const m of messages) {
      if (m.role !== 'system') continue
      if (typeof m.content === 'string') {
        parts.push(m.content)
      } else {
        for (const block of m.content as ContentBlock[]) {
          if (block.type === 'text') parts.push(block.text)
        }
      }
    }
    return parts.length > 0 ? parts.join('\n\n') : undefined
  }

  /**
   * Converts internal `ChatMessage` objects to the Anthropic API message format,
   * filtering out system messages (folded into the top-level `system` prompt —
   * see {@link formatSystemPrompt}).
   * Maps generic `ContentBlock` attachment types to Anthropic's native format.
   * @param messages - The chat messages to format.
   * @returns The formatted messages array for the Anthropic API.
   */
  private formatMessages(messages: ChatMessage[]): Array<{ role: string; content: unknown }> {
    return messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content:
          typeof m.content === 'string'
            ? m.content
            : (m.content as ContentBlock[]).map((block) => this.formatBlock(block)),
      }))
  }

  /**
   * Maps a generic `ContentBlock` to the Anthropic API content block format.
   * @param block - The content block to format.
   * @returns The Anthropic-native block representation.
   */
  private formatBlock(block: ContentBlock): Record<string, unknown> {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'image':
        return {
          type: 'image',
          source: { type: 'base64', media_type: block.mediaType, data: block.data },
        }
      case 'document':
        return {
          type: 'document',
          source: { type: 'base64', media_type: block.mediaType, data: block.data },
        }
      case 'audio':
        return {
          type: 'text',
          text: `[Audio attachment (${block.mediaType}) — not supported by this provider]`,
        }
      case 'video':
        return {
          type: 'text',
          text: `[Video attachment (${block.mediaType}) — not supported by this provider]`,
        }
      case 'tool_use':
        return {
          type: 'tool_use',
          id: toAnthropicToolId(block.id),
          name: block.name,
          input: block.input,
        }
      case 'tool_result':
        return {
          type: 'tool_result',
          tool_use_id: toAnthropicToolId(block.tool_use_id),
          content: block.content,
        }
      default:
        return block as Record<string, unknown>
    }
  }

  /**
   * Converts internal `AITool` definitions to the Anthropic API tool format
   * with `name`, `description`, and `input_schema` fields.
   * @param tools - The AI tool definitions to format.
   * @returns The formatted tools array for the Anthropic API.
   */
  private formatTools(tools: AITool[]): Array<Record<string, unknown>> {
    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }))
  }

  /**
   * Parses a non-streaming Anthropic API response into `ChatEvent` objects.
   * @param data - The raw API response data to parse.
   * @yields {ChatEvent} Chat events parsed from the response content blocks and usage data.
   */
  private *parseNonStreamingResponse(data: Record<string, unknown>): Iterable<ChatEvent> {
    const content = data.content as Array<Record<string, unknown>> | undefined
    if (content) {
      for (const block of content) {
        if (block.type === 'text') {
          yield { type: 'text', content: block.text as string }
        } else if (block.type === 'tool_use') {
          yield {
            type: 'tool_use',
            id: block.id as string,
            name: block.name as string,
            input: block.input,
          }
        } else if (block.type === 'thinking') {
          // The streaming path yields 'thinking' events via thinking_delta;
          // a non-streaming response (params.stream === false) carries the
          // same content as a single 'thinking' block that was previously
          // silently dropped here — callers using stream:false with thinking
          // enabled lost the thinking output with no signal it ever existed.
          yield { type: 'thinking', content: block.thinking as string }
        }
      }
    }

    const usage = data.usage as
      | {
          input_tokens?: number
          output_tokens?: number
          output_tokens_details?: { thinking_tokens?: number | null } | null
          cache_creation_input_tokens?: number | null
          cache_read_input_tokens?: number | null
          speed?: string
          service_tier?: string
          server_tool_use?: ServerToolUse | null
        }
      | undefined
    const servedSpeed = parseSpeed(usage)
    const reasoning = usage?.output_tokens_details?.thinking_tokens
    yield {
      type: 'done',
      usage: {
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
        ...(usage?.cache_creation_input_tokens
          ? { cacheCreationInputTokens: usage.cache_creation_input_tokens }
          : {}),
        ...(usage?.cache_read_input_tokens
          ? { cacheReadInputTokens: usage.cache_read_input_tokens }
          : {}),
        ...(servedSpeed ? { speed: servedSpeed } : {}),
        ...webSearchUsage(usage?.server_tool_use?.web_search_requests),
      },
    }
  }

  /**
   * Parses a streaming SSE response from the Anthropic API, yielding
   * `ChatEvent` objects as they arrive (text deltas, tool use, done with usage).
   * @param response - The fetch Response with an SSE body stream.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: AnthropicCallContext,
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
    const state: AnthropicStreamState = {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      speed: null,
      webSearchRequests: null,
      webSearchBlocks: 0,
      pendingTool: null,
      pendingThinking: null,
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        let yielded = false
        for (const event of this.processSSELines(lines, state, call)) {
          yielded = true
          yield event
          // A mid-stream provider error (Anthropic sends `overloaded_error` as an
          // SSE `error` event AFTER a 200 OK during high load) means the turn was
          // truncated. Stop here and do NOT fall through to the trailing `done` —
          // a `done` reports the truncated turn to the consumer as a successful
          // completion, so the caller's overload/retry recovery never fires.
          // Mirrors the HTTP-level error path (yield error; return).
          if (event.type === 'error') return
        }
        // We received data from the API but it produced no ChatEvent — e.g. a
        // `ping` or an empty/keepalive event. (Tool-input chunks now yield a
        // `tool_input_delta` instead of falling through here, so a large
        // streaming tool input keeps the UI live rather than going silent.) The
        // connection is still alive, so signal liveness to reset the consumer's
        // inter-event stream timeout, which would otherwise false-fire.
        if (!yielded) yield { type: 'keep_alive' }
      }

      // Flush any remaining data in the buffer after EOF
      if (buffer.trim()) {
        for (const event of this.processSSELines(buffer.split('\n'), state, call)) {
          yield event
          if (event.type === 'error') return
        }
      }

      // Emit any tool call still pending after stream ends (safety net for missing content_block_stop)
      if (state.pendingTool) {
        let input: unknown = {}
        try {
          input = JSON.parse(state.pendingTool.inputJson)
        } catch (_error) {
          // Best-effort: malformed JSON from a truncated stream yields an empty input object
        }
        yield {
          type: 'tool_use',
          id: state.pendingTool.id,
          name: state.pendingTool.name,
          input,
        }
        state.pendingTool = null
      }
    } finally {
      // Cancel the body whenever this generator stops before the stream is
      // exhausted — a mid-stream SSE `error` event (overloaded_error) or a
      // consumer that stops iterating. A live-but-unread body holds its
      // connection out of the pool until GC reclaims it — the same strand the
      // retry loop's body release fixes for discarded 429s. Cancel is a no-op
      // on an exhausted stream, and best-effort overall: a body already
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

    yield { type: 'done', usage: snapshotUsage(state), provider: call.meta }
  }

  /**
   * Processes an array of SSE lines from the Anthropic streaming response, yielding
   * ChatEvent objects for text deltas, thinking, tool use, and usage updates.
   *
   * @param lines - Raw SSE lines to process.
   * @param state - Mutable stream state (token counters, pending blocks).
   * @yields {ChatEvent} Chat events extracted from the SSE lines.
   */
  private *processSSELines(
    lines: string[],
    state: AnthropicStreamState,
    call: AnthropicCallContext,
  ): Iterable<ChatEvent> {
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const json = line.slice(6).trim()
      if (json === '[DONE]') continue

      try {
        const event = JSON.parse(json) as Record<string, unknown>
        const eventType = event.type as string

        // The reply's own identity, recorded for the caller: Anthropic names the
        // message it is streaming in `message_start` (and repeats it on
        // `message_delta`), with the model that answered. Recorded rather than
        // asserted — a proxy in front of the API may rewrite either.
        const message = event.message as { id?: unknown; model?: unknown } | undefined
        if (typeof message?.id === 'string') call.meta.responseId = message.id
        if (typeof message?.model === 'string') call.meta.model = message.model
        // Anthropic echoes no request identity today; a proxy that does is
        // checked here so another request's reply is never streamed on as ours.
        const echoedRequest =
          typeof event.request_id === 'string'
            ? event.request_id
            : typeof event.requestId === 'string'
              ? event.requestId
              : undefined
        if (echoedRequest !== undefined && echoedRequest !== call.meta.requestId) {
          logger.error('Provider echoed a different identity — this reply is not ours', {
            requestId: call.meta.requestId,
            echoedRequestId: echoedRequest,
            responseId: call.meta.responseId,
            traceId: call.meta.traceId,
          })
          yield { type: 'error', message: t('ai.error.apiError'), errorKey: 'ai.error.apiError' }
          return
        }

        if (eventType === 'content_block_delta') {
          const delta = event.delta as Record<string, unknown>
          if (delta.type === 'text_delta') {
            yield { type: 'text', content: delta.text as string }
          } else if (delta.type === 'input_json_delta' && state.pendingTool) {
            const chunk = delta.partial_json as string
            state.pendingTool.inputJson += chunk
            // Emit the chunk's char count as real progress (re-arms the
            // consumer's stream timeout and drives the live token counter)
            // instead of letting it fall through to a silent keep_alive — the
            // root cause of the dead loading indicator while a large tool input
            // streams in. Just the count, not the content (the consumer
            // coalesces these and only needs the magnitude).
            yield {
              type: 'tool_input_delta',
              id: state.pendingTool.id,
              chars: chunk.length,
              // Raw partial-JSON chunk — server-side only; the handler accumulates
              // it to extract short display fields (e.g. file path) for the live
              // tool-card label before the args finish streaming.
              text: chunk,
            }
          } else if (delta.type === 'thinking_delta' && state.pendingThinking !== null) {
            const chunk = delta.thinking as string
            state.pendingThinking += chunk
            yield { type: 'thinking', content: chunk }
          }
        } else if (eventType === 'content_block_start') {
          const block = event.content_block as Record<string, unknown>
          if (block.type === 'tool_use') {
            state.pendingTool = {
              id: block.id as string,
              name: block.name as string,
              inputJson: '',
            }
            // Surface the tool start immediately (id + name) so the client shows
            // activity before the full input finishes streaming.
            yield { type: 'tool_use_start', id: block.id as string, name: block.name as string }
          } else if (block.type === 'thinking') {
            state.pendingThinking = ''
          } else if (block.type === 'server_tool_use' && block.name === 'web_search') {
            // Billed per search. Counted here so a stream cut before
            // message_delta (which carries the reported count) still meters it.
            state.webSearchBlocks++
          }
        } else if (eventType === 'content_block_stop') {
          // Emit completed tool_use with accumulated input
          if (state.pendingTool) {
            let input: unknown = {}
            try {
              input = JSON.parse(state.pendingTool.inputJson)
            } catch (_error) {
              // Best-effort: malformed accumulated JSON falls back to empty input object
            }
            yield {
              type: 'tool_use',
              id: state.pendingTool.id,
              name: state.pendingTool.name,
              input,
            }
            state.pendingTool = null
          }
          // Thinking block complete — deltas were already yielded incrementally
          if (state.pendingThinking !== null) {
            state.pendingThinking = null
          }
        } else if (eventType === 'message_delta') {
          const usage = event.usage as
            | {
                output_tokens?: number
                output_tokens_details?: { thinking_tokens?: number | null } | null
                server_tool_use?: ServerToolUse | null
                speed?: string
                service_tier?: string
              }
            | undefined
          state.speed = parseSpeed(usage) ?? state.speed
          const reasoning = usage?.output_tokens_details?.thinking_tokens
          if (typeof reasoning === 'number') state.reasoningOutputTokens = reasoning
          const reportedSearches = usage?.server_tool_use?.web_search_requests
          if (typeof reportedSearches === 'number') state.webSearchRequests = reportedSearches
          if (typeof usage?.output_tokens === 'number') state.outputTokens = usage.output_tokens
          if (usage?.output_tokens || typeof reasoning === 'number') {
            // Metering snapshot (latest wins): if the stream is cut after this
            // point, the consumer books these provider-reported counts instead
            // of dropping the turn (see the ChatEvent 'usage' contract).
            yield { type: 'usage', usage: snapshotUsage(state) }
          }
        } else if (eventType === 'message_start') {
          const message = event.message as Record<string, unknown>
          const usage = message?.usage as
            | {
                input_tokens?: number
                cache_creation_input_tokens?: number | null
                cache_read_input_tokens?: number | null
                speed?: string
                service_tier?: string
              }
            | undefined
          const servedSpeed = parseSpeed(usage)
          if (servedSpeed) state.speed = servedSpeed
          if (usage?.input_tokens) state.inputTokens = usage.input_tokens
          if (usage?.cache_creation_input_tokens)
            state.cacheCreationInputTokens = usage.cache_creation_input_tokens
          if (usage?.cache_read_input_tokens)
            state.cacheReadInputTokens = usage.cache_read_input_tokens
          // message_start carries the FULL input-side counts (fresh + cache read
          // + cache write) before any output streams — for long-context agentic
          // turns this is the bulk of the turn's cost. Snapshot it immediately so
          // an abort mid-generation still meters the input the provider bills.
          if (usage) {
            yield { type: 'usage', usage: snapshotUsage(state) }
          }
        } else if (eventType === 'error') {
          // Anthropic can emit an `error` SSE event MID-STREAM (after a 200 OK) —
          // most commonly `overloaded_error` during high load, the streaming
          // analogue of an HTTP 529. It matches no content branch above, so
          // without this it was silently dropped and the stream fell through to a
          // misleading `done` — a truncated turn reported as a successful
          // completion. Surface it as a real `error` event (mapped to the same
          // actionable messages as the HTTP-level path) so the consumer's overload
          // handling fires instead. Also satisfies the no-silent-swallow rule.
          const streamError = event.error as { type?: string; message?: string } | undefined
          const errorType = streamError?.type ?? ''
          logger.error('Anthropic streaming error event', {
            errorType,
            message: streamError?.message,
          })
          const clientMessage =
            errorType === 'overloaded_error'
              ? 'AI service is temporarily overloaded. Please try again in a moment.'
              : errorType === 'rate_limit_error'
                ? 'AI rate limit exceeded. Please try again shortly.'
                : 'AI service error. Please try again.'
          yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
        }
      } catch (error) {
        logger.debug('Skipping malformed SSE JSON line', { json, error })
      }
    }
  }
}

/**
 * Creates an Anthropic Claude AI provider instance.
 *
 * @param config - Anthropic-specific configuration (API key, model, max tokens, base URL).
 * @returns An `AIProvider` backed by the Anthropic Messages API.
 */
export function createProvider(config?: AnthropicConfig): AIProvider {
  return new AnthropicAIProvider(config)
}
