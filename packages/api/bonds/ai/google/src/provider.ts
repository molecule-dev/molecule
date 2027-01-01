/**
 * Google Gemini implementation of AIProvider.
 *
 * Uses the Google Generative Language REST API
 * (`models/{model}:streamGenerateContent`) with raw `fetch` — no SDK — for
 * streaming chat completions with tool use. Mirrors the shape of
 * `@molecule/api-ai-anthropic` / `@molecule/api-ai-openai` so the same handler
 * code can dispatch to any provider.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import { randomUUID } from 'node:crypto'

import './secrets.js'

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

import type { GoogleConfig } from './types.js'

const logger = getLogger()

/**
 * `ChatParams.endUserId` is deliberately NOT forwarded: the Gemini
 * `generateContent` API has no end-user attribution field (no `metadata.user_id`,
 * no `user`), so there is nothing to put it in. Attribution for this provider has
 * to come from separating keys/projects per tenant instead. Revisit if Google
 * adds one — every other bond in this category sends it.
 */

/**
 * Google's documented placeholder `thoughtSignature` for a function call the
 * model did not produce itself (history injected or carried over from another
 * model); it tells Gemini to skip signature validation for that call.
 */
const FOREIGN_CALL_THOUGHT_SIGNATURE = 'skip_thought_signature_validator'

/**
 * Whether a stored tool-call signature is a Gemini thought signature — a
 * base64 token — rather than another provider's replay data or nothing.
 *
 * @param signature - The `tool_use.signature` from history.
 * @returns True when it can be echoed to Gemini as `thoughtSignature`.
 */
function isGeminiSignature(signature: string | undefined): signature is string {
  return typeof signature === 'string' && /^[A-Za-z0-9+/_-]+={0,2}$/.test(signature)
}

/**
 * The call as the wire saw it, so a reply can be checked against the request
 * that asked for it and named afterwards. See `ProviderResponseMeta` — the same
 * shape every bond reports (canonical implementation: `@molecule/api-ai-deepseek`).
 */
interface GoogleCallContext {
  readonly meta: ProviderResponseMeta
  readonly endUserId?: string
}

/** Mutable state shared across SSE line-processing calls for the Gemini streaming parser. */
interface GoogleStreamState {
  /**
   * Prompt token count reported by `usageMetadata.promptTokenCount` — the TOTAL
   * effective prompt, cached content included. {@link snapshotUsage} subtracts
   * {@link GoogleStreamState.cachedInputTokens} before reporting it.
   */
  inputTokens: number
  /** Response candidate tokens, excluding thoughts. */
  candidateTokens: number
  reasoningOutputTokens?: number
  /** Cached-content token count reported by `usageMetadata.cachedContentTokenCount` — a SUBSET of `inputTokens`. */
  cachedInputTokens: number
  /** Monotonic counter used to synthesize stable ids for streamed function calls. */
  toolCounter: number
  /**
   * Search queries issued through server-side `GOOGLE_SEARCH_WEB` tool calls
   * (the `toolCall` parts sent when function tools are present). Every round
   * of searching appears here; `groundingMetadata` lists only the last one.
   */
  searchQueriesInvoked: number
  /** Most queries any `groundingMetadata.webSearchQueries` listed. */
  searchQueriesGrounded: number
}

/**
 * Builds a `TokenUsage` from the stream state's provider-reported counters —
 * shared by the mid-stream `usage` snapshots and the terminal `done` event so
 * the two can never diverge.
 *
 * `promptTokenCount` INCLUDES the cached portion — Gemini documents it as "the
 * total effective prompt size meaning this includes the number of tokens in the
 * cached content" — so `cachedContentTokenCount` is a SUBSET, not an addition.
 * The input buckets are disjoint (consumers price each at its own rate),
 * so the cached share is subtracted here, exactly as the OpenAI-compatible bonds
 * subtract `prompt_tokens_details.cached_tokens` from `prompt_tokens`. Passing
 * `promptTokenCount` through raw billed the cached tokens TWICE: once at the full
 * input rate and again at the cache-read rate, which cancelled out the entire
 * point of context caching in the meter. (Anthropic needs no subtraction — it
 * reports `input_tokens` and `cache_read_input_tokens` already disjoint.)
 *
 * @param state - The streaming parser state.
 * @returns Usage so far, with reasoning included in the output total.
 */
function snapshotUsage(state: GoogleStreamState): TokenUsage {
  const reasoning = state.reasoningOutputTokens
  return {
    inputTokens: Math.max(0, state.inputTokens - state.cachedInputTokens),
    outputTokens: state.candidateTokens + (reasoning ?? 0),
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
    ...(reasoning ? { meteredOutputTokens: state.candidateTokens } : {}),
    ...(state.cachedInputTokens ? { cacheReadInputTokens: state.cachedInputTokens } : {}),
    ...webSearchUsage(state),
  }
}

/**
 * The `webSearchRequests` part of a `TokenUsage`. Google bills search
 * grounding per query issued, so this is the larger of the two places queries
 * are reported (see {@link GoogleStreamState.searchQueriesInvoked}).
 *
 * @param state - The streaming parser state.
 * @returns A spreadable partial: the query count when any ran, else nothing.
 */
function webSearchUsage(state: GoogleStreamState): Pick<TokenUsage, 'webSearchRequests'> {
  const queries = Math.max(state.searchQueriesInvoked, state.searchQueriesGrounded)
  return queries > 0 ? { webSearchRequests: queries } : {}
}

/**
 * Record a candidate's `groundingMetadata.webSearchQueries` on the state.
 *
 * @param candidate - A Gemini response candidate.
 * @param state - Mutable stream state to update.
 */
function applyGrounding(candidate: Record<string, unknown>, state: GoogleStreamState): void {
  const grounding = candidate.groundingMetadata as { webSearchQueries?: unknown } | undefined
  if (Array.isArray(grounding?.webSearchQueries)) {
    state.searchQueriesGrounded = Math.max(
      state.searchQueriesGrounded,
      grounding.webSearchQueries.length,
    )
  }
}

/**
 * Read the upstream's explanation from a rejected response body: its error
 * code and `message`, the message bounded to 500 characters.
 *
 * Google's own rejected-body shape is `{ error: { code, message, status } }`
 * (e.g. `RESOURCE_EXHAUSTED` during high load) — `code` is NUMERIC there and
 * the semantic code lives in `status`, so that field is read through the same
 * `type` slot the OpenAI-compatible bonds use.
 *
 * @param text - The rejected response's body text.
 * @returns The upstream error, or `undefined` when the body carried neither field.
 */
function parseUpstreamError(text: string): { type?: string; message?: string } | undefined {
  let error: { type?: unknown; code?: unknown; status?: unknown; message?: unknown } | undefined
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
        : typeof error?.status === 'string'
          ? error.status
          : undefined
  const message = typeof error?.message === 'string' ? error.message.slice(0, 500) : undefined
  if (!type && !message) return undefined
  return { ...(type ? { type } : {}), ...(message ? { message } : {}) }
}

/**
 * Google Gemini AI provider that implements the `AIProvider` interface using
 * the Generative Language REST API with support for streaming, tool use,
 * multimodal content, and system instructions.
 */
class GoogleAIProvider implements AIProvider {
  readonly name = 'google'
  private apiKey: string
  private defaultModel: string
  private baseUrl: string
  private onRateLimit?: AiRateLimitCallback

  constructor(config: GoogleConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.GOOGLE_AI_API_KEY ?? ''
    this.defaultModel = config.model ?? process.env.GOOGLE_AI_MODEL ?? 'gemini-helium'
    this.onRateLimit = config.onRateLimit
    this.baseUrl = (
      config.baseUrl ??
      process.env.GOOGLE_AI_BASE_URL ??
      'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/+$/, '')

    // Fail fast with an actionable local error rather than a cryptic 401 on the
    // first request. The default `provider` export constructs lazily on first
    // use, so this surfaces the moment the provider is actually used. A key is
    // required only for the official endpoint. A custom baseUrl can use a
    // keyless self-hosted server without the authentication header.
    const usingCustomEndpoint = Boolean(config.baseUrl ?? process.env.GOOGLE_AI_BASE_URL)
    if (!this.apiKey && !usingCustomEndpoint) {
      throw new Error(
        'GOOGLE_AI_API_KEY is not set. Add it to your environment to use the Google Gemini AI provider.',
      )
    }
  }

  /**
   * Sends a chat request and yields streamed events (text, thinking, tool use, usage, done/error).
   *
   * @param params - Chat parameters including messages, model, system prompt, and tools.
   * @yields {ChatEvent} Chat events including text chunks, tool use requests, usage snapshots, done signals, and errors.
   */
  async *chat(params: ChatParams): AsyncIterable<ChatEvent> {
    const model = params.model ?? this.defaultModel
    const streaming = params.stream !== false

    const body = this.buildRequestBody(params, model)

    // Per-call correlation (see ChatParams.requestId): our own handle for this
    // request, sent as a header and reported back alongside whatever the
    // provider says about the answer.
    const requestId = params.requestId ?? randomUUID()
    const call: GoogleCallContext = {
      meta: { requestId, endpoint: this.baseUrl },
      endUserId: params.endUserId,
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Mol-Request-Id': requestId,
    }
    if (this.apiKey) headers['X-Goog-Api-Key'] = this.apiKey

    // Default timeout of 5 minutes to prevent hung connections.
    // Caller can override via params.signal for custom timeouts / cancellation.
    const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
    const signal = params.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS)

    const method = streaming ? 'streamGenerateContent' : 'generateContent'
    const query = streaming ? '?alt=sse' : ''
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:${method}${query}`

    // Retry with exponential backoff for rate limits (429) and transient
    // server errors (500 INTERNAL / 503 UNAVAILABLE).
    const MAX_RETRIES = 3
    let response: Response | null = null
    // The rejected body already read by the retry loop, when this attempt ended
    // on a 429/500/503: a body reads only once, so the error path below must
    // reuse it instead of calling `text()` a second time (which throws).
    let rejectedBody: string | undefined
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      rejectedBody = undefined
      try {
        response = await fetch(url, {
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
        // while awaiting the headers. A raw `TypeError: fetch failed` /
        // `TimeoutError` escaping this generator carries no `errorKey`, so the
        // caller's error classification never fires for that whole phase —
        // answer with the sanitized event every other failure of this method
        // yields.
        if (params.signal?.aborted) throw error
        logger.error('Google request failed before a response arrived', { error })
        yield {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        }
        return
      }

      if (response.status === 429 || response.status === 500 || response.status === 503) {
        // Read the body once: an unread body pins its connection, and only the
        // body says what the upstream actually refused the request for.
        try {
          rejectedBody = await response.text()
        } catch (error) {
          // The CALLER's cancellation still ends the request with their own
          // error; this bond's own default timeout is a deadline, not a
          // cancellation, and only loses the reason — the body counts as read
          // (a native body is disturbed even when its pending read rejects, so
          // the terminal error path must not call text() a second time) and the
          // retry policy goes on (the same guard the moonshot bond applies).
          if (params.signal?.aborted) throw params.signal.reason
          rejectedBody = ''
          if (signal.aborted) break
          logger.debug('Google rejected response body could not be read', { error })
        }
        // Google's 429 carries `RESOURCE_EXHAUSTED` for BOTH an ordinary rate
        // limit and an exhausted quota (the Gemini docs tell them apart only
        // by message text), so no code here is distinct enough to stop
        // retrying on: the reason is reported and the budget is kept.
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
        // 500 INTERNAL is a transient server fault, not a capacity signal —
        // only genuine rate-limit/overload statuses reach the callback.
        if (response.status !== 500) {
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
        }
        if (willRetry) {
          logger.warn('Google AI API rate limited, retrying', {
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
      // A 429/500/503 body was already read by the retry loop; a body reads
      // only once, so reuse that text instead of asking the response again.
      // Any other terminal error body is read here — guarded, because the
      // status is already known and an unreadable detail (a connection reset
      // while the error document streams) may only downgrade the message; it
      // must never escape this generator as a raw `TypeError: terminated`,
      // which carries no `errorKey` and so defeats the caller's error
      // classification.
      let errorBody = ''
      if (rejectedBody !== undefined) {
        errorBody = rejectedBody
      } else {
        try {
          errorBody = await response!.text()
        } catch (error) {
          logger.warn('Google API error body could not be read', {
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
        // Best-effort: detail already has an HTTP-status fallback; a non-JSON
        // body is only used when short enough to be a real message, not a page.
        if (errorBody.length > 0 && errorBody.length < 200) detail = errorBody
      }
      // Log full detail server-side for debugging; return a sanitized message.
      logger.error('Google AI API error', { status: response!.status, detail })
      const clientMessage =
        response!.status === 429
          ? 'AI rate limit exceeded. Please try again shortly.'
          : response!.status === 401 || response!.status === 403
            ? 'AI service configuration error.'
            : response!.status === 400 &&
                /token count|exceeds the maximum|context.*length|too many tokens|input token/i.test(
                  detail,
                )
              ? "Conversation too long for the model's context window. Use /compact to free space, or start a new conversation."
              : response!.status === 400 || response!.status === 404 || response!.status === 422
                ? 'AI request was invalid — check the model and request parameters.'
                : response!.status === 500 || response!.status === 503
                  ? 'AI service is temporarily overloaded. Please try again in a moment.'
                  : 'AI service error. Please try again.'
      // Mirror the sibling providers (anthropic/openai/…): emit a sanitized
      // `error` event and return — do NOT throw. molecule-dev's chat-handler
      // routes an emitted error event through a `case 'error':` branch that is a
      // DIFFERENT path from its outer try/catch, so throwing here would take the
      // wrong consumer path and break cross-provider consistency.
      yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
      return
    }

    if (!streaming) {
      // A 2xx body that is not JSON (a proxy/WAF interstitial, a captive
      // portal) must yield the error event like every other failure — a raw
      // SyntaxError thrown out of this generator carries no errorKey and
      // surfaces as a crash, not an API error the caller can classify.
      let data: Record<string, unknown>
      try {
        data = (await response!.json()) as Record<string, unknown>
      } catch (error) {
        logger.error('Google API returned a non-JSON success body', {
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

    // Whatever the transport exposes about this call.
    const traceId =
      response!.headers.get('x-request-id') ?? response!.headers.get('request-id') ?? undefined
    if (traceId) call.meta.traceId = traceId

    yield* this.parseStreamingResponse(response!, call, params.signal)
  }

  /**
   * Maps `ChatParams` to a Gemini `generateContent` request body.
   *
   * @param params - The chat parameters.
   * @param model - The resolved model id (used to gate model-specific config).
   * @returns The Gemini request body.
   */
  private buildRequestBody(params: ChatParams, model: string): Record<string, unknown> {
    const toolNameMap = this.buildToolNameMap(params.messages)

    // BYO / provider-native tunables. Root keys are spread as a BASE (the
    // structural fields below win); a `generationConfig` object here is merged
    // INTO the built generationConfig (see below) rather than replacing it.
    const extraBody = params.extraBody ?? {}
    const extraGenerationConfig =
      extraBody.generationConfig && typeof extraBody.generationConfig === 'object'
        ? (extraBody.generationConfig as Record<string, unknown>)
        : {}
    const body: Record<string, unknown> = {
      ...extraBody,
      contents: this.formatMessages(params.messages, toolNameMap),
    }

    const system = this.formatSystemInstruction(params.messages, params.system)
    if (system) {
      body.systemInstruction = { parts: [{ text: system }] }
    }

    // Server tools: only Gemini-native built-ins the API actually defines are
    // forwarded ('google_search' grounding); anything else is dropped — an
    // unknown tool entry fails the WHOLE request (the glm-5.3-flash bug class).
    const googleSearch = (params.serverTools ?? []).some((st) => st.type === 'google_search')
    const toolEntries: Array<Record<string, unknown>> = []
    if (params.tools?.length) {
      toolEntries.push(...this.formatTools(params.tools))
    }
    if (googleSearch) {
      toolEntries.push({ google_search: {} })
    }
    if (toolEntries.length > 0) {
      body.tools = toolEntries
      const toolConfig: Record<string, unknown> = {}
      if (params.tools?.length && params.toolChoice) {
        const forceOne = typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool'
        const functionCallingConfig: Record<string, unknown> = {
          // 'auto' → model decides; 'required' / forced-tool → must call a tool.
          mode: params.toolChoice === 'auto' ? 'AUTO' : 'ANY',
        }
        if (forceOne) {
          // Restrict ANY-mode to the single requested tool — stronger than
          // 'required', which only guarantees *some* tool.
          functionCallingConfig.allowedFunctionNames = [
            (params.toolChoice as { type: 'tool'; name: string }).name,
          ]
        }
        toolConfig.functionCallingConfig = functionCallingConfig
      }
      if (googleSearch && params.tools?.length) {
        // Combining built-in tools with function declarations is a 400 on
        // Gemini 3.x unless this flag rides along ("Please enable
        // tool_config.include_server_side_tool_invocations to use Built-in
        // tools with Function calling."). Verified live 2026-08-28.
        toolConfig.includeServerSideToolInvocations = true
      }
      if (Object.keys(toolConfig).length > 0) body.toolConfig = toolConfig
    }

    const generationConfig: Record<string, unknown> = { ...extraGenerationConfig }
    if (params.temperature !== undefined) generationConfig.temperature = params.temperature
    if (params.maxTokens !== undefined) generationConfig.maxOutputTokens = params.maxTokens
    // Thinking is best-effort: only Gemini 2.5+ ("thinking") models accept
    // `thinkingConfig`; 2.0 / 1.5 reject it with a 400. Gate on the model so an
    // explicitly-passed older id never breaks the request.
    if (params.thinking && this.supportsThinking(model)) {
      const thinkingConfig: Record<string, unknown> = { includeThoughts: true }
      // Prefer the caller-resolved native `thinkingLevel` (Gemini 3.x:
      // low|medium|high from the model catalog) over the legacy token budget —
      // and NEVER send both: "You can only set only one of thinking budget and
      // thinking level" is a 400 (verified live 2026-08-28). Before this, the
      // effort value was silently ignored and every level sent the same
      // budget, making the user's effort picker a no-op on Gemini.
      if (params.thinking.effort) {
        thinkingConfig.thinkingLevel = params.thinking.effort
      } else if (typeof params.thinking.budgetTokens === 'number') {
        thinkingConfig.thinkingBudget = params.thinking.budgetTokens
      }
      generationConfig.thinkingConfig = thinkingConfig
    }
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig

    return body
  }

  /**
   * Whether a model id accepts `generationConfig.thinkingConfig`. Gemini 2.5+
   * (and explicit "thinking" variants) support it; older models 400 on it.
   *
   * This is an allow-list on purpose: an id it does not match only sends no
   * thinking block, where a wrong match would fail the whole request. It
   * matches by VERSION number, and `gemini-helium` (the flash-tier successor
   * of gemini-4-hydrogen, GA 2026-12-18) has none, so it is named here —
   * otherwise every effort level the catalog offers on it was silently never
   * sent. A new Google id without a version number needs an alternative here.
   *
   * @param model - The model id.
   * @returns True if the model supports thinking config.
   */
  private supportsThinking(model: string): boolean {
    return /gemini-2\.5|gemini-[3-9]|gemini-helium|thinking/i.test(model)
  }

  /**
   * Indexes every `tool_use` block by its id → name across the whole
   * conversation. Gemini's `functionResponse` requires the function *name*, but
   * the generic `tool_result` block only carries the `tool_use_id`, so the name
   * is recovered from the matching earlier `tool_use`.
   *
   * @param messages - The chat messages.
   * @returns A map of tool-use id to tool name.
   */
  private buildToolNameMap(messages: ChatMessage[]): Map<string, string> {
    const map = new Map<string, string>()
    for (const m of messages) {
      if (typeof m.content === 'string') continue
      for (const block of m.content) {
        if (block.type === 'tool_use') map.set(block.id, block.name)
      }
    }
    return map
  }

  /**
   * Builds the top-level `systemInstruction` prompt. The `system` parameter
   * comes first; a `role: 'system'` message in `messages` is then folded in,
   * in conversation order, joined with a blank line — Gemini's API takes no
   * inline system message, so folding is the only way the instruction reaches
   * the model. A string contributes itself and content blocks contribute
   * their text parts; non-text blocks are skipped there (a system prompt is
   * text only).
   *
   * @param messages - The conversation.
   * @param system - The caller's system prompt, when set.
   * @returns The system prompt to send, or undefined when there is none.
   */
  private formatSystemInstruction(messages: ChatMessage[], system?: string): string | undefined {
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
   * Converts internal `ChatMessage` objects to Gemini `contents`, filtering out
   * system messages (folded into the top-level `systemInstruction` —
   * see {@link formatSystemInstruction}) and mapping roles (user→user,
   * assistant→model).
   *
   * @param messages - The chat messages to format.
   * @param toolNameMap - Map of tool-use id → name for resolving tool results.
   * @returns The Gemini `contents` array.
   */
  private formatMessages(
    messages: ChatMessage[],
    toolNameMap: Map<string, string>,
  ): Array<{ role: string; parts: unknown[] }> {
    return messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts:
          typeof m.content === 'string'
            ? [{ text: m.content }]
            : (m.content as ContentBlock[]).map((block) => this.formatBlock(block, toolNameMap)),
      }))
  }

  /**
   * Maps a generic `ContentBlock` to a Gemini `Part`.
   *
   * @param block - The content block to format.
   * @param toolNameMap - Map of tool-use id → name for resolving tool results.
   * @returns The Gemini part representation.
   */
  private formatBlock(
    block: ContentBlock,
    toolNameMap: Map<string, string>,
  ): Record<string, unknown> {
    switch (block.type) {
      case 'text':
        return { text: block.text }
      case 'image':
      case 'document':
      case 'audio':
      case 'video':
        // Gemini accepts inline base64 media (images, PDFs, audio, video) as
        // `inlineData`; the model itself decides what it can interpret.
        return { inlineData: { mimeType: block.mediaType, data: block.data } }
      case 'tool_use':
        // `thoughtSignature` (surfaced to callers as `signature`) MUST be
        // echoed on replayed functionCall parts: Gemini 3.x rejects a replayed
        // call without it (400 "Function call is missing a thought_signature")
        // and rejects one that is not its own base64 token (400 "Base64
        // decoding failed"). A call Gemini did not make — history from another
        // model after a mid-conversation switch — gets Google's documented
        // placeholder instead (verified 200 on 3.8-flash and 3.1-pro,
        // 2026-09-26).
        return {
          functionCall: { name: block.name, args: block.input ?? {} },
          thoughtSignature: isGeminiSignature(block.signature)
            ? block.signature
            : FOREIGN_CALL_THOUGHT_SIGNATURE,
        }
      case 'tool_result':
        return {
          functionResponse: {
            name: toolNameMap.get(block.tool_use_id) ?? block.tool_use_id,
            response: this.normalizeToolResponse(block.content),
          },
        }
      default:
        return block as Record<string, unknown>
    }
  }

  /**
   * Normalizes a tool result's content into the JSON object Gemini's
   * `functionResponse.response` requires (a struct). Non-object content is
   * wrapped under a `result` key.
   *
   * @param content - The raw tool result content.
   * @returns A JSON object suitable for `functionResponse.response`.
   */
  private normalizeToolResponse(content: string | unknown): Record<string, unknown> {
    if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
      return content as Record<string, unknown>
    }
    return { result: content }
  }

  /**
   * Converts internal `AITool` definitions to Gemini's single-entry `tools`
   * array of `functionDeclarations`.
   *
   * @param tools - The AI tool definitions to format.
   * @returns The Gemini `tools` array.
   */
  private formatTools(tools: AITool[]): Array<Record<string, unknown>> {
    return [
      {
        functionDeclarations: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      },
    ]
  }

  /**
   * Parses a non-streaming Gemini response into `ChatEvent` objects.
   *
   * @param data - The parsed JSON response body.
   * @yields {ChatEvent} Text, thinking, tool-use, and a final done event.
   */
  private *parseNonStreamingResponse(data: Record<string, unknown>): Iterable<ChatEvent> {
    const state: GoogleStreamState = {
      inputTokens: 0,
      candidateTokens: 0,
      cachedInputTokens: 0,
      toolCounter: 0,
      searchQueriesInvoked: 0,
      searchQueriesGrounded: 0,
    }
    const candidates = data.candidates as Array<Record<string, unknown>> | undefined
    for (const candidate of candidates ?? []) {
      applyGrounding(candidate, state)
      const content = candidate.content as { parts?: Array<Record<string, unknown>> } | undefined
      for (const part of content?.parts ?? []) {
        yield* this.emitPart(part, state)
      }
    }
    this.applyUsage(data.usageMetadata, state)
    yield { type: 'done', usage: snapshotUsage(state) }
  }

  /**
   * Parses a streaming SSE response from Gemini's `streamGenerateContent`,
   * yielding `ChatEvent`s as they arrive (text, thinking, tool use, usage).
   *
   * @param response - The fetch Response with an SSE body stream.
   * @param call - The call context for identity checks and reporting.
   * @param callerSignal - The CALLER's abort signal, when one was passed. Only
   * its abort propagates as a throw; this bond's own default timeout is a
   * deadline and answers with the sanitized error event instead.
   * @yields {ChatEvent} Chat events as they arrive from the SSE stream.
   */
  private async *parseStreamingResponse(
    response: Response,
    call: GoogleCallContext,
    callerSignal?: AbortSignal,
  ): AsyncIterable<ChatEvent> {
    const reader = response.body?.getReader()
    if (!reader) {
      yield {
        type: 'error',
        message: t('ai.error.noResponseBody', undefined, {
          defaultValue: 'No response from AI service.',
        }),
        errorKey: 'ai.error.noResponseBody',
      }
      return
    }

    const decoder = new TextDecoder()
    let buffer = ''
    const state: GoogleStreamState = {
      inputTokens: 0,
      candidateTokens: 0,
      cachedInputTokens: 0,
      toolCounter: 0,
      searchQueriesInvoked: 0,
      searchQueriesGrounded: 0,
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
          // A mid-stream error (overload/rate-limit during high load, sent as a
          // `data: {"error": {...}}` chunk) means the turn was truncated. Stop
          // here and do NOT fall through to the trailing `done`, which would
          // report the truncated turn as a successful completion and skip the
          // consumer's overload/retry recovery.
          if (event.type === 'error') return
        }
        // We received data from the API but it produced no ChatEvent — e.g. an
        // SSE comment/ping or an empty chunk. The connection is still alive, so
        // signal liveness to reset the consumer's inter-event stream timeout,
        // which would otherwise false-fire.
        if (!yielded) yield { type: 'keep_alive' }
      }

      // Flush any remaining data in the buffer after EOF.
      if (buffer.trim()) {
        for (const event of this.processSSELines(buffer.split('\n'), state, call)) {
          yield event
          if (event.type === 'error') return
        }
      }
    } catch (error) {
      // The CALLER's own abort (a deliberate client disconnect) is not a
      // provider failure: propagate it as-is (throw) with NO `error` event —
      // the consumer books the last usage snapshot per the metering contract.
      // It is keyed on the CALLER's signal, not the error's name: this bond's
      // own 5-minute default timeout is a deadline, not a cancellation, and
      // answers with the sanitized event like every other failure below.
      if (callerSignal?.aborted) throw error
      // Any other stream/parse failure mirrors the sibling providers: emit a
      // sanitized `error` event and return (do NOT throw).
      logger.error('Google AI stream error', { error })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
      return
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

    yield { type: 'done', usage: snapshotUsage(state), provider: call.meta }
  }

  /**
   * Processes an array of SSE lines from Gemini's streaming response, yielding
   * ChatEvents for text/thinking deltas, tool calls, and usage snapshots.
   *
   * @param lines - Raw SSE lines to process.
   * @param state - Mutable stream state (token counters, tool counter).
   * @yields {ChatEvent} Chat events extracted from the SSE lines.
   */
  private *processSSELines(
    lines: string[],
    state: GoogleStreamState,
    call: GoogleCallContext,
  ): Iterable<ChatEvent> {
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const json = line.slice(5).trim()
      if (!json || json === '[DONE]') continue

      try {
        const chunk = JSON.parse(json) as Record<string, unknown>

        // What the provider says about the answer: the model version that
        // served it, and (when the endpoint echoes one) a response id. Gemini
        // names no per-response id of its own, so responseId stays unset unless
        // a proxy supplies one.
        if (typeof chunk.modelVersion === 'string') call.meta.model = chunk.modelVersion
        if (typeof chunk.responseId === 'string') call.meta.responseId = chunk.responseId
        const echoedUser = typeof chunk.user === 'string' ? chunk.user : undefined
        if (
          echoedUser !== undefined &&
          call.endUserId !== undefined &&
          echoedUser !== call.endUserId
        ) {
          logger.error('Provider echoed a different identity — this reply is not ours', {
            requestId: call.meta.requestId,
            responseId: call.meta.responseId,
            traceId: call.meta.traceId,
          })
          yield {
            type: 'error',
            message: t('ai.error.apiError', undefined, {
              defaultValue: 'AI service error. Please try again.',
            }),
            errorKey: 'ai.error.apiError',
          }
          return
        }

        // Gemini can deliver a mid-stream error chunk shaped
        // { error: { code, message, status } } (e.g. status "UNAVAILABLE" /
        // "RESOURCE_EXHAUSTED" during high load) — it has no `candidates`, so
        // without this it is silently dropped and the stream falls through to a
        // misleading `done`, reporting a truncated turn as a successful
        // completion. Surface it as a real error event (also satisfies the
        // no-silent-swallow rule).
        const streamError = chunk.error as
          { code?: number; message?: string; status?: string } | undefined
        if (streamError) {
          const detail = `${streamError.status ?? ''} ${streamError.code ?? ''} ${streamError.message ?? ''}`
          logger.error('Google AI streaming error event', {
            code: streamError.code,
            status: streamError.status,
            message: streamError.message,
          })
          const clientMessage = /unavailable|overload|capacity|503|529/i.test(detail)
            ? 'AI service is temporarily overloaded. Please try again in a moment.'
            : /resource_exhausted|rate.?limit|429|quota/i.test(detail)
              ? 'AI rate limit exceeded. Please try again shortly.'
              : 'AI service error. Please try again.'
          yield { type: 'error', message: clientMessage, errorKey: 'ai.error.apiError' }
          continue
        }
        const candidates = chunk.candidates as Array<Record<string, unknown>> | undefined
        const searchesBefore = Math.max(state.searchQueriesInvoked, state.searchQueriesGrounded)
        for (const candidate of candidates ?? []) {
          applyGrounding(candidate, state)
          const content = candidate.content as
            { parts?: Array<Record<string, unknown>> } | undefined
          for (const part of content?.parts ?? []) {
            yield* this.emitPart(part, state)
          }
        }
        const searchesRan =
          Math.max(state.searchQueriesInvoked, state.searchQueriesGrounded) > searchesBefore
        if (chunk.usageMetadata || searchesRan) {
          this.applyUsage(chunk.usageMetadata, state)
          // Metering snapshot (latest wins): if the stream is cut after this
          // point, the consumer books these provider-reported counts instead of
          // dropping the turn (see the ChatEvent 'usage' contract).
          yield { type: 'usage', usage: snapshotUsage(state) }
        }
      } catch (error) {
        logger.debug('Skipping malformed Google SSE JSON line', { json, error })
      }
    }
  }

  /**
   * Emits the ChatEvent(s) for a single Gemini `Part`: text, thinking (a part
   * flagged `thought: true`), or a function call (a synthesized `tool_use_start`
   * followed by the complete `tool_use` — Gemini delivers call args in one chunk
   * rather than streaming them).
   *
   * @param part - The Gemini part.
   * @param state - Mutable stream state (used to synthesize a stable tool id).
   * @yields {ChatEvent} The events for this part.
   */
  private *emitPart(part: Record<string, unknown>, state: GoogleStreamState): Iterable<ChatEvent> {
    if (typeof part.text === 'string' && part.text.length > 0) {
      if (part.thought === true) {
        yield { type: 'thinking', content: part.text }
      } else {
        yield { type: 'text', content: part.text }
      }
      return
    }

    // A server-side tool invocation (Google Search run by the provider when
    // function tools are also present): nothing to surface, but billed per query.
    const toolCall = part.toolCall as
      { toolType?: string; args?: { queries?: unknown } } | undefined
    if (toolCall) {
      if (toolCall.toolType === 'GOOGLE_SEARCH_WEB') {
        const queries = toolCall.args?.queries
        state.searchQueriesInvoked += Array.isArray(queries) ? queries.length : 1
      }
      return
    }

    const functionCall = part.functionCall as { name?: string; args?: unknown } | undefined
    if (functionCall) {
      const id = `call_${++state.toolCounter}`
      const name = String(functionCall.name ?? '')
      // Gemini 3.x attaches a part-level `thoughtSignature` to functionCall
      // parts; it must be persisted by the caller and echoed on replay (see
      // formatBlock) or the NEXT request in the tool loop is a 400. Surface it
      // as the event's `signature`.
      const signature =
        typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
          ? part.thoughtSignature
          : undefined
      // Surface the tool start immediately so the client shows activity, then
      // the complete call (Gemini does not stream partial function-call args).
      yield { type: 'tool_use_start', id, name }
      yield {
        type: 'tool_use',
        id,
        name,
        input: functionCall.args ?? {},
        ...(signature ? { signature } : {}),
      }
    }
  }

  /**
   * Folds a Gemini `usageMetadata` object into the stream state's counters.
   *
   * @param usageMetadata - The raw `usageMetadata` from a response chunk.
   * @param state - Mutable stream state to update.
   */
  private applyUsage(usageMetadata: unknown, state: GoogleStreamState): void {
    const usage = usageMetadata as
      | {
          promptTokenCount?: number
          candidatesTokenCount?: number
          thoughtsTokenCount?: number
          cachedContentTokenCount?: number
        }
      | undefined
    if (!usage) return
    if (typeof usage.promptTokenCount === 'number') state.inputTokens = usage.promptTokenCount
    if (typeof usage.candidatesTokenCount === 'number') {
      state.candidateTokens = usage.candidatesTokenCount
    }
    if (typeof usage.thoughtsTokenCount === 'number') {
      state.reasoningOutputTokens = usage.thoughtsTokenCount
    }
    if (typeof usage.cachedContentTokenCount === 'number') {
      state.cachedInputTokens = usage.cachedContentTokenCount
    }
  }
}

/**
 * Creates a Google Gemini AI provider instance.
 *
 * @param config - Google-specific configuration (API key, base URL, model).
 * @returns An `AIProvider` backed by the Google Generative Language REST API.
 */
export function createProvider(config?: GoogleConfig): AIProvider {
  return new GoogleAIProvider(config)
}
