/**
 * Turns OpenRouter's `/chat/completions` replies — a JSON body, or an SSE
 * stream of OpenAI-format chunks — into the core `ChatEvent`s.
 *
 * @module
 */

import type { ChatEvent, ProviderResponseMeta, TokenUsage } from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { trackOpenRouterFailure } from './transport.js'
import type { OpenRouterUsageCallback, OpenRouterUsageReport } from './types.js'
import { apiErrorEvent, isRecord, streamErrorEvent } from './utilities.js'

const logger = getLogger()

/** What the parsers need to know about the call that produced the reply. */
export interface ResponseContext {
  /** The call's identity, filled in further as the reply reveals it; reported on `done`. */
  meta: ProviderResponseMeta
  /** The caller's `ChatParams.endUserId`, checked against any `user` the reply echoes. */
  endUserId?: string
  /** The config's usage/cost callback. */
  onUsage?: OpenRouterUsageCallback
}

/** OpenRouter's usage object, split into the core's `TokenUsage` and its billing fields. */
export interface ParsedUsage {
  /** Token usage in the core's shape (uncached input; cached reads/writes reported apart). */
  usage: TokenUsage
  /** Credits (USD) OpenRouter charged, when reported. */
  cost?: number
  /** Whether the call ran on the account's own provider key. */
  isByok?: boolean
  /** What the upstream provider charged, in USD, when reported. */
  upstreamInferenceCost?: number
}

/** A tool call whose arguments are still streaming in. */
interface PendingTool {
  id: string
  name: string
  argsJson: string
  /** Whether `tool_use_start` has been emitted for it. */
  started: boolean
}

/** Mutable state of one SSE stream. */
interface StreamState {
  /** The latest usage object seen (OpenRouter sends it on the final chunk). */
  rawUsage: unknown
  /** The upstream provider OpenRouter routed the request to. */
  upstreamProvider?: string
  /** Tool calls accumulating across deltas, by their `index`. */
  pendingTools: Map<number, PendingTool>
}

/**
 * A finite, non-negative number from the wire, or `undefined`.
 *
 * @param value - The parsed value.
 * @returns The number, or `undefined` when it is not one.
 */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Read OpenRouter's usage object. `prompt_tokens` counts every input token, so
 * the cached reads (`prompt_tokens_details.cached_tokens`) and cache writes
 * (`cache_write_tokens`) are taken out of `inputTokens` and reported in their
 * own fields — the same split the other AI bonds report, so a consumer's cost
 * math does not count them twice.
 *
 * @param raw - The `usage` object from the reply, or anything else when it had none.
 * @returns The token usage and billing fields.
 */
export function parseUsage(raw: unknown): ParsedUsage {
  const usage = isRecord(raw) ? raw : {}
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {}
  const completionDetails = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : {}
  const costDetails = isRecord(usage.cost_details) ? usage.cost_details : {}

  const promptTokens = count(usage.prompt_tokens) ?? 0
  const cached = count(promptDetails.cached_tokens) ?? 0
  const cacheWrite = count(promptDetails.cache_write_tokens)
  const reasoning = count(completionDetails.reasoning_tokens)
  const cost = count(usage.cost)
  const upstreamInferenceCost = count(costDetails.upstream_inference_cost)

  return {
    usage: {
      inputTokens: Math.max(0, promptTokens - cached - (cacheWrite ?? 0)),
      outputTokens: count(usage.completion_tokens) ?? 0,
      ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
      cacheReadInputTokens: cached,
      ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite } : {}),
    },
    ...(cost !== undefined ? { cost } : {}),
    ...(typeof usage.is_byok === 'boolean' ? { isByok: usage.is_byok } : {}),
    ...(upstreamInferenceCost !== undefined ? { upstreamInferenceCost } : {}),
  }
}

/**
 * Hand the usage and cost report to the config's `onUsage` callback. Its
 * failure is logged and never breaks the reply.
 *
 * @param context - The call's context.
 * @param parsed - The parsed usage.
 * @param upstreamProvider - The upstream provider OpenRouter named, when it did.
 */
function reportUsage(
  context: ResponseContext,
  parsed: ParsedUsage,
  upstreamProvider: string | undefined,
): void {
  if (!context.onUsage) return
  const { meta } = context
  const report: OpenRouterUsageReport = {
    requestId: meta.requestId ?? '',
    ...(meta.responseId ? { responseId: meta.responseId } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(upstreamProvider ? { upstreamProvider } : {}),
    ...parsed,
  }
  try {
    context.onUsage(report)
  } catch (error) {
    // Host-app telemetry; its failure must never break the reply.
    logger.warn('onUsage callback threw', { error })
  }
}

/**
 * Record the reply's identity, and check the identity it echoes against the
 * request's — a reply carrying somebody else's identity is not ours to show.
 *
 * @param event - A parsed reply body or chunk.
 * @param context - The call's context.
 * @returns `true` when the reply echoed a different user or request id.
 */
function recordIdentity(event: Record<string, unknown>, context: ResponseContext): boolean {
  const { meta } = context
  if (typeof event.id === 'string' && event.id) meta.responseId = event.id
  if (typeof event.model === 'string' && event.model) meta.model = event.model
  const echoedUser = typeof event.user === 'string' ? event.user : undefined
  const echoedRequest =
    typeof event.request_id === 'string'
      ? event.request_id
      : typeof event.requestId === 'string'
        ? event.requestId
        : undefined
  const wrongUser =
    echoedUser !== undefined && context.endUserId !== undefined && echoedUser !== context.endUserId
  const wrongRequest = echoedRequest !== undefined && echoedRequest !== meta.requestId
  if (!wrongUser && !wrongRequest) return false
  logger.error('Provider echoed a different identity — this reply is not ours', {
    requestId: meta.requestId,
    echoedUser: wrongUser ? echoedUser : undefined,
    echoedRequestId: wrongRequest ? echoedRequest : undefined,
    responseId: meta.responseId,
    traceId: meta.traceId,
  })
  trackOpenRouterFailure('chat', 'OpenRouterIdentityMismatch')
  return true
}

/**
 * The `error` event for an error OpenRouter reported inside a 2xx reply — an
 * `error` object on the body or chunk, or a choice that finished with
 * `finish_reason: 'error'` (the upstream failed after the reply began).
 *
 * @param event - A parsed reply body or chunk.
 * @returns The `error` ChatEvent, or `undefined` when the reply reported no error.
 */
function inlineError(event: Record<string, unknown>): ChatEvent | undefined {
  const error = event.error
  const choices = Array.isArray(event.choices) ? event.choices : []
  const finishedWithError = choices.some(
    (choice) => isRecord(choice) && choice.finish_reason === 'error',
  )
  if (!isRecord(error) && typeof error !== 'string' && !finishedWithError) return undefined

  const code = isRecord(error) && error.code !== undefined ? String(error.code) : undefined
  const message = isRecord(error)
    ? typeof error.message === 'string'
      ? error.message
      : ''
    : typeof error === 'string'
      ? error
      : 'finish_reason: error'
  logger.error('OpenRouter reported an error inside the reply', { code, message })
  trackOpenRouterFailure('chat', 'OpenRouterStreamError', code)
  return streamErrorEvent(`${code ?? ''} ${message}`)
}

/**
 * The tool call's arguments, parsed; `{}` when they are empty or malformed.
 *
 * @param argsJson - The arguments as the model wrote them.
 * @returns The parsed input.
 */
function parseArguments(argsJson: string): unknown {
  if (!argsJson) return {}
  try {
    return JSON.parse(argsJson)
  } catch (error) {
    // Malformed tool arguments are unusable; the tool gets an empty input.
    logger.debug('OpenRouter tool-call arguments were not valid JSON', { error })
    return {}
  }
}

/**
 * The reasoning text on a message or delta: OpenRouter's `reasoning` field, or
 * `reasoning_content`, which some upstreams pass through.
 *
 * @param source - A message or delta.
 * @returns The reasoning text, or `undefined` when there is none.
 */
function reasoningText(source: Record<string, unknown>): string | undefined {
  if (typeof source.reasoning === 'string' && source.reasoning) return source.reasoning
  if (typeof source.reasoning_content === 'string' && source.reasoning_content) {
    return source.reasoning_content
  }
  return undefined
}

/**
 * Parse a non-streaming `/chat/completions` reply.
 *
 * @param data - The parsed JSON body.
 * @param context - The call's context.
 * @yields {ChatEvent} Thinking, text and tool-use events, then `done` with usage (or `error`).
 */
export function* parseCompletion(data: unknown, context: ResponseContext): Iterable<ChatEvent> {
  if (!isRecord(data)) {
    logger.error('OpenRouter returned a success body that is not a JSON object')
    trackOpenRouterFailure('chat', 'OpenRouterInvalidResponse')
    yield apiErrorEvent()
    return
  }
  if (recordIdentity(data, context)) {
    yield apiErrorEvent()
    return
  }
  const error = inlineError(data)
  if (error) {
    yield error
    return
  }

  const choices = Array.isArray(data.choices) ? data.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : {}
  const message = isRecord(choice.message) ? choice.message : {}

  const reasoning = reasoningText(message)
  if (reasoning) yield { type: 'thinking', content: reasoning }
  if (typeof message.content === 'string' && message.content.length > 0) {
    yield { type: 'text', content: message.content }
  }
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const call of toolCalls) {
    if (!isRecord(call)) continue
    const fn = isRecord(call.function) ? call.function : {}
    yield {
      type: 'tool_use',
      id: typeof call.id === 'string' ? call.id : '',
      name: typeof fn.name === 'string' ? fn.name : '',
      input: parseArguments(typeof fn.arguments === 'string' ? fn.arguments : ''),
    }
  }

  const parsed = parseUsage(data.usage)
  reportUsage(context, parsed, typeof data.provider === 'string' ? data.provider : undefined)
  yield { type: 'done', usage: parsed.usage, provider: context.meta }
}

/**
 * Apply one parsed SSE chunk to the stream state.
 *
 * @param event - The parsed chunk.
 * @param state - The stream state.
 * @param context - The call's context.
 * @yields {ChatEvent} The events the chunk carries; an `error` event ends the stream.
 */
function* processChunk(
  event: Record<string, unknown>,
  state: StreamState,
  context: ResponseContext,
): Iterable<ChatEvent> {
  if (recordIdentity(event, context)) {
    yield apiErrorEvent()
    return
  }
  if (typeof event.provider === 'string' && event.provider) state.upstreamProvider = event.provider
  if (event.usage !== undefined && event.usage !== null) state.rawUsage = event.usage

  const error = inlineError(event)
  if (error) {
    yield error
    return
  }

  const choices = Array.isArray(event.choices) ? event.choices : []
  for (const choice of choices) {
    if (!isRecord(choice) || !isRecord(choice.delta)) continue
    const { delta } = choice
    const reasoning = reasoningText(delta)
    if (reasoning) yield { type: 'thinking', content: reasoning }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      yield { type: 'text', content: delta.content }
    }
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const call of toolCalls) {
      if (!isRecord(call)) continue
      const index = typeof call.index === 'number' ? call.index : 0
      const fn = isRecord(call.function) ? call.function : {}
      const tool = state.pendingTools.get(index) ?? {
        id: '',
        name: '',
        argsJson: '',
        started: false,
      }
      if (typeof call.id === 'string' && call.id) tool.id = call.id
      if (typeof fn.name === 'string' && fn.name) tool.name = fn.name
      state.pendingTools.set(index, tool)
      // Surface the call as soon as its id and name are known, before the
      // arguments finish streaming, so the client shows activity at once.
      if (!tool.started && tool.id && tool.name) {
        tool.started = true
        yield { type: 'tool_use_start', id: tool.id, name: tool.name }
      }
      if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
        tool.argsJson += fn.arguments
        // Real progress (re-arms the consumer's stream timeout and drives its
        // live token count) rather than a silent keep_alive.
        yield {
          type: 'tool_input_delta',
          id: tool.id,
          chars: fn.arguments.length,
          text: fn.arguments,
        }
      }
    }
  }
}

/**
 * Parse SSE lines into chunks and apply each one. Comment lines (OpenRouter's
 * `: OPENROUTER PROCESSING` keep-alives), `[DONE]` and unparsable lines carry
 * no events.
 *
 * @param lines - Complete SSE lines.
 * @param state - The stream state.
 * @param context - The call's context.
 * @yields {ChatEvent} The events the lines carry.
 */
function* processLines(
  lines: string[],
  state: StreamState,
  context: ResponseContext,
): Iterable<ChatEvent> {
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) continue
    const json = line.slice(5).trim()
    if (!json || json === '[DONE]') continue
    let event: unknown
    try {
      event = JSON.parse(json)
    } catch (error) {
      logger.debug('Skipping malformed OpenRouter SSE line', { error })
      continue
    }
    if (isRecord(event)) yield* processChunk(event, state, context)
  }
}

/**
 * Parse a streaming `/chat/completions` reply.
 *
 * A read that produces no event (a keep-alive comment, an empty delta) yields
 * `keep_alive`, so the consumer's stream timeout does not fire while the model
 * is alive. An `error` event ends the stream with no `done`. Tool calls are
 * flushed as `tool_use` once the stream ends, then `done` reports the usage
 * OpenRouter sent on its final chunk.
 *
 * @param response - The 2xx response whose body is an SSE stream.
 * @param context - The call's context.
 * @yields {ChatEvent} Thinking, text, tool and keep-alive events, then `done` (or `error`).
 */
export async function* parseStream(
  response: Response,
  context: ResponseContext,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    trackOpenRouterFailure('chat', 'OpenRouterNoResponseBody')
    yield {
      type: 'error',
      message: 'No response body from OpenRouter.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new TextDecoder()
  const state: StreamState = { rawUsage: undefined, pendingTools: new Map() }
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let yielded = false
      for (const event of processLines(lines, state, context)) {
        yielded = true
        yield event
        if (event.type === 'error') return
      }
      if (!yielded) yield { type: 'keep_alive' }
    }
    buffer += decoder.decode()
    for (const event of processLines(buffer.split('\n'), state, context)) {
      yield event
      if (event.type === 'error') return
    }
  } finally {
    // Release the connection whenever the generator stops early (an error
    // event, or a consumer that stops iterating): an unread body holds its
    // connection out of the pool. Best-effort — a body already destroyed by
    // an abort or a reset must not turn cleanup into a second failure.
    try {
      await reader.cancel()
    } catch (error) {
      logger.debug('OpenRouter stream could not be cancelled', { error })
    }
    reader.releaseLock()
  }

  for (const tool of state.pendingTools.values()) {
    yield { type: 'tool_use', id: tool.id, name: tool.name, input: parseArguments(tool.argsJson) }
  }

  const parsed = parseUsage(state.rawUsage)
  reportUsage(context, parsed, state.upstreamProvider)
  yield { type: 'done', usage: parsed.usage, provider: context.meta }
}
