/**
 * Reads Mistral chat completion responses — a whole JSON completion or an SSE
 * stream of chunks — into `ChatEvent`s.
 *
 * @module
 */

import type { ChatEvent, ProviderResponseMeta, TokenUsage } from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { mintToolCallId } from './messages.js'
import { parseErrorBody, reportFailure } from './transport.js'
import { apiErrorEvent, isRecord, parseJson, streamErrorEvent } from './utilities.js'

const logger = getLogger()

/** A tool call accumulating across stream chunks. */
interface PendingTool {
  /** The call's position in the reply, when the stream numbers its calls. */
  index: number | undefined
  id: string
  name: string
  argsJson: string
  /** Guards the one-shot `tool_use_start` emission. */
  started: boolean
}

/** Mutable state of one streamed reply. */
interface StreamState {
  /** The call as the wire saw it; the reply's own id and model are recorded here. */
  meta: ProviderResponseMeta
  /** The latest `usage` object the stream reported (Mistral sends it on the last chunk). */
  usage: unknown
  tools: PendingTool[]
  /** Whether the reply ended on the wire: a finish reason or the `[DONE]` marker arrived. */
  finished: boolean
}

/**
 * Read a token count off the wire.
 *
 * @param value - The reported count.
 * @returns The count, or 0 when it is missing or not a positive number.
 */
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * Convert Mistral's `usage` object to `TokenUsage`.
 *
 * @param usage - The `usage` object of a completion or its last stream chunk.
 * @returns The normalized token usage.
 */
function toTokenUsage(usage: unknown): TokenUsage {
  const reported = isRecord(usage) ? usage : {}
  const details = isRecord(reported.prompt_tokens_details) ? reported.prompt_tokens_details : {}
  const completionDetails = isRecord(reported.completion_tokens_details)
    ? reported.completion_tokens_details
    : {}
  const cached = count(details.cached_tokens)
  const reasoning = count(completionDetails.reasoning_tokens)
  const tier = reported.service_tier
  return {
    // Uncached and cached input are reported separately, so the consumer's
    // context and cost math does not count the cached subset twice.
    inputTokens: Math.max(0, count(reported.prompt_tokens) - cached),
    outputTokens: count(reported.completion_tokens),
    ...(reasoning > 0 ? { reasoningOutputTokens: reasoning } : {}),
    cacheReadInputTokens: cached,
    // The tier Mistral says served the request: priority capacity is its fast tier.
    ...(tier === 'priority' ? { speed: 'fast' as const } : {}),
    ...(tier === 'standard' ? { speed: 'standard' as const } : {}),
  }
}

/**
 * Join the text of a `thinking` chunk's parts.
 *
 * @param thinking - The chunk's `thinking` value.
 * @returns The reasoning text.
 */
function thinkingText(thinking: unknown): string {
  if (typeof thinking === 'string') return thinking
  if (!Array.isArray(thinking)) return ''
  return thinking
    .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

/**
 * Turn message content into events. Mistral sends content as a string, or —
 * from reasoning models — as a list of chunks mixing `thinking` and `text`.
 *
 * @param content - A message's or a delta's `content`.
 * @yields {ChatEvent} Text and thinking events.
 */
function* contentEvents(content: unknown): Iterable<ChatEvent> {
  if (typeof content === 'string') {
    if (content.length > 0) yield { type: 'text', content }
    return
  }
  if (!Array.isArray(content)) return
  for (const chunk of content) {
    if (!isRecord(chunk)) continue
    if (chunk.type === 'text' && typeof chunk.text === 'string' && chunk.text.length > 0) {
      yield { type: 'text', content: chunk.text }
    } else if (chunk.type === 'thinking') {
      const text = thinkingText(chunk.thinking)
      if (text.length > 0) yield { type: 'thinking', content: text }
    }
  }
}

/**
 * Read a tool call's arguments as JSON text. Mistral sends them as a JSON
 * string or as an already-parsed object.
 *
 * @param value - The call's `function.arguments`.
 * @returns The arguments as JSON text ('' when there are none).
 */
function argumentsText(value: unknown): string {
  if (typeof value === 'string') return value
  return isRecord(value) ? JSON.stringify(value) : ''
}

/**
 * Parse a tool call's accumulated arguments.
 *
 * @param argsJson - The arguments as JSON text.
 * @returns The parsed input, or `{}` when there is none or it is not valid JSON.
 */
function parseToolInput(argsJson: string): unknown {
  return (argsJson ? parseJson(argsJson) : undefined) ?? {}
}

/**
 * Read a tool call's id, treating the placeholder `"null"` as no id.
 *
 * @param value - The call's `id`.
 * @returns The id, or `undefined` when the call carries none.
 */
function toolCallId(value: unknown): string | undefined {
  return typeof value === 'string' && value && value !== 'null' ? value : undefined
}

/**
 * Find the pending tool call a stream delta belongs to, starting a new one
 * when it belongs to none. A delta that carries an id belongs to the call with
 * that id. One without an id continues the latest call at its index, unless
 * it names a function and that call already has one — then it is a new call.
 * (Mistral sends each call whole, and may give every call index 0.)
 *
 * @param tools - The calls pending so far.
 * @param id - The delta's tool-call id, when it carries one.
 * @param index - The delta's index, when it carries one.
 * @param name - The delta's function name, when it carries one.
 * @returns The pending call the delta updates.
 */
function slotFor(
  tools: PendingTool[],
  id: string | undefined,
  index: number | undefined,
  name: string | undefined,
): PendingTool {
  let slot: PendingTool | undefined
  if (id) {
    slot = tools.find((tool) => tool.id === id)
  } else {
    for (const tool of tools) {
      if (index === undefined || tool.index === index) slot = tool
    }
    if (slot && name && slot.name) slot = undefined
  }
  if (!slot) {
    slot = { index, id: id ?? '', name: '', argsJson: '', started: false }
    tools.push(slot)
  }
  return slot
}

/**
 * Fold a delta's tool calls into the pending calls.
 *
 * @param tools - The calls pending so far.
 * @param calls - The delta's `tool_calls`.
 * @yields {ChatEvent} `tool_use_start` once per call, and `tool_input_delta` progress.
 */
function* acceptToolCalls(tools: PendingTool[], calls: unknown[]): Iterable<ChatEvent> {
  for (const call of calls) {
    if (!isRecord(call)) continue
    const fn = isRecord(call.function) ? call.function : {}
    const name = typeof fn.name === 'string' && fn.name ? fn.name : undefined
    const index = typeof call.index === 'number' ? call.index : undefined
    const tool = slotFor(tools, toolCallId(call.id), index, name)
    if (name) tool.name = name
    // A call Mistral sent without an id still needs one to pair with its result.
    if (!tool.id && tool.name) tool.id = mintToolCallId()
    // Surface the tool start once id + name are known, before the arguments
    // finish streaming, so the client shows activity immediately.
    if (!tool.started && tool.id && tool.name) {
      tool.started = true
      yield { type: 'tool_use_start', id: tool.id, name: tool.name }
    }
    const chunk = argumentsText(fn.arguments)
    if (chunk.length > 0) {
      tool.argsJson += chunk
      // Real progress for the consumer's stream timeout and token counter: the
      // chunk's size, with the raw text for server-side display-field extraction.
      yield { type: 'tool_input_delta', id: tool.id, chars: chunk.length, text: chunk }
    }
  }
}

/**
 * Record the reply's own identity for the caller.
 *
 * @param data - A completion or a stream chunk.
 * @param meta - The call's metadata, updated in place.
 */
function recordIdentity(data: Record<string, unknown>, meta: ProviderResponseMeta): void {
  if (typeof data.id === 'string') meta.responseId = data.id
  if (typeof data.model === 'string') meta.model = data.model
}

/**
 * Parse a non-streaming `/chat/completions` response.
 *
 * @param data - The parsed JSON response body.
 * @param meta - The call's metadata; the reply's id and model are added to it.
 * @yields {ChatEvent} Thinking, text and tool-use events, then `done` (or `error`).
 */
export function* parseCompletion(
  data: Record<string, unknown>,
  meta: ProviderResponseMeta,
): Iterable<ChatEvent> {
  recordIdentity(data, meta)
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined
  const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined
  if (!isRecord(choice) || !message) {
    // A 2xx JSON body with no completion in it is not an empty reply.
    reportFailure('chat', 'MistralInvalidResponse')
    logger.error('Mistral API returned a success body with no completion', {
      responseId: meta.responseId,
    })
    yield apiErrorEvent()
    return
  }

  yield* contentEvents(message.content)
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!isRecord(call)) continue
      const fn = isRecord(call.function) ? call.function : {}
      yield {
        type: 'tool_use',
        id: toolCallId(call.id) ?? mintToolCallId(),
        name: typeof fn.name === 'string' ? fn.name : '',
        input: parseToolInput(argumentsText(fn.arguments)),
      }
    }
  }

  if (choice.finish_reason === 'error') {
    reportFailure('chat', 'MistralGenerationError')
    logger.error('Mistral ended the completion with an error', { responseId: meta.responseId })
    yield apiErrorEvent()
    return
  }
  yield { type: 'done', usage: toTokenUsage(data.usage), provider: meta }
}

/**
 * Process complete SSE lines from Mistral's `/chat/completions` stream.
 *
 * @param lines - Individual SSE lines to parse.
 * @param state - Mutable stream state: usage, pending tool calls, identity.
 * @yields {ChatEvent} Text, thinking and tool-progress events; `error` ends the reply.
 */
function* readLines(lines: string[], state: StreamState): Iterable<ChatEvent> {
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      state.finished = true
      continue
    }
    const chunk = parseJson(payload)
    if (!isRecord(chunk)) {
      logger.debug('Skipping malformed Mistral SSE line', { length: payload.length })
      continue
    }

    // A mid-stream failure arrives as an error object in place of a chunk —
    // most importantly rate limiting or overload under load. It must end the
    // reply as an error, never fall through to a `done` for a truncated turn.
    if (chunk.object === 'error' || (chunk.error !== undefined && chunk.error !== null)) {
      const error = parseErrorBody(payload)
      reportFailure('chat', 'MistralStreamError', error?.code ?? error?.type)
      logger.error('Mistral streaming error event', { code: error?.code, type: error?.type })
      yield streamErrorEvent(`${error?.code ?? ''} ${error?.type ?? ''} ${error?.message ?? ''}`)
      return
    }

    recordIdentity(chunk, state.meta)
    if (isRecord(chunk.usage)) state.usage = chunk.usage
    if (!Array.isArray(chunk.choices)) continue
    for (const choice of chunk.choices) {
      if (!isRecord(choice)) continue
      if (isRecord(choice.delta)) {
        yield* contentEvents(choice.delta.content)
        if (Array.isArray(choice.delta.tool_calls)) {
          yield* acceptToolCalls(state.tools, choice.delta.tool_calls)
        }
      }
      if (choice.finish_reason === 'error') {
        reportFailure('chat', 'MistralGenerationError')
        logger.error('Mistral ended the stream with an error', {
          responseId: state.meta.responseId,
        })
        yield apiErrorEvent()
        return
      }
      if (typeof choice.finish_reason === 'string') state.finished = true
    }
  }
}

/**
 * Parse a streaming SSE response from `/chat/completions`.
 *
 * @param response - The fetch Response whose body is an SSE stream.
 * @param meta - The call's metadata; the reply's id and model are added to it.
 * @yields {ChatEvent} Incremental text, thinking, keep-alive and tool events, then `done` (or `error`).
 */
export async function* parseCompletionStream(
  response: Response,
  meta: ProviderResponseMeta,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    reportFailure('chat', 'MistralNoResponseBody')
    yield {
      type: 'error',
      message: 'No response body from Mistral.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new TextDecoder()
  const state: StreamState = { meta, usage: undefined, tools: [], finished: false }
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let yielded = false
      for (const event of readLines(lines, state)) {
        yielded = true
        yield event
        // An error means the turn was truncated: stop here, with no `done`.
        if (event.type === 'error') return
      }
      // Data arrived but produced no ChatEvent (an SSE comment, an empty
      // delta, the usage chunk). The model is still alive — signal liveness so
      // the consumer's inter-event stream timeout does not fire mid-generation.
      if (!yielded) yield { type: 'keep_alive' }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const event of readLines([buffer], state)) {
        yield event
        if (event.type === 'error') return
      }
    }

    if (!state.finished) {
      // The body closed cleanly but the reply never ended: no finish reason and
      // no `[DONE]`. Something between Mistral and this process cut the stream,
      // and a cut reply must not be reported as a complete one.
      reportFailure('chat', 'MistralStreamTruncated')
      logger.error('Mistral stream closed before the reply finished', {
        responseId: meta.responseId,
      })
      yield apiErrorEvent()
      return
    }

    for (const tool of state.tools) {
      yield {
        type: 'tool_use',
        id: tool.id || mintToolCallId(),
        name: tool.name,
        input: parseToolInput(tool.argsJson),
      }
    }
  } finally {
    // Cancel the body whenever this generator stops before the stream is
    // exhausted — a mid-stream error event or a consumer that stops iterating.
    // A live-but-unread body holds its connection out of the pool. Cancel is a
    // no-op on an exhausted stream, and best-effort overall: a body already
    // destroyed by a caller abort or a connection reset must not turn cleanup
    // into a secondary failure.
    try {
      await reader.cancel()
    } catch (_error) {
      // Best-effort release only — the body may already be destroyed, or the
      // transport may not expose cancel; the lock release below still runs.
    }
    reader.releaseLock()
  }

  yield { type: 'done', usage: toTokenUsage(state.usage), provider: meta }
}
