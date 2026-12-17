/**
 * Turns Groq's `POST /chat/completions` responses — a JSON completion or an
 * SSE stream of chunks — into the core `ChatEvent`s.
 *
 * Nothing on the wire is trusted to have its documented type: every field is
 * read as `unknown` and checked before use, so a gateway's odd reply degrades
 * to a missing field instead of a thrown TypeError.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import type { ChatEvent, ProviderResponseMeta, TokenUsage } from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { trackGroqFailure } from './transport.js'
import { apiErrorEvent, isRecord, streamErrorEvent } from './utilities.js'

const logger = getLogger()

/** One JSON object from the wire, its fields unchecked. */
type WireObject = Record<string, unknown>

/** A tool call accumulating across stream deltas. */
interface PendingToolCall {
  id: string
  name: string
  argsJson: string
  /** Guards the one-shot `tool_use_start` once the id and name are known. */
  started: boolean
}

/** Mutable state of one stream. */
interface StreamState {
  /** The latest usage object Groq sent. */
  usage: WireObject | undefined
  /** Tool calls by their `index`, in arrival order. */
  pendingTools: Map<number, PendingToolCall>
}

/**
 * A wire value as an object, when it is one.
 *
 * @param value - The wire value.
 * @returns The object, or `undefined` for anything else.
 */
const asRecord = (value: unknown): WireObject | undefined => (isRecord(value) ? value : undefined)

/**
 * A wire value as a list, when it is one.
 *
 * @param value - The wire value.
 * @returns The elements, or an empty list for anything else.
 */
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/**
 * A wire value as a non-empty string, when it is one.
 *
 * @param value - The wire value.
 * @returns The string, or `undefined` for anything else.
 */
const asText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * A wire number, or 0 when the field is missing or not a finite number.
 *
 * @param value - The wire value.
 * @returns The number.
 */
const numberOr0 = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

/**
 * The usage object of a completion or chunk. `stream_options.include_usage`
 * puts it at the top level of a final chunk; Groq also reports it under
 * `x_groq` on a stream's last content chunk.
 *
 * @param response - A completion or a stream chunk.
 * @returns The usage object, when the response carried one.
 */
function usageOf(response: WireObject): WireObject | undefined {
  return asRecord(response.usage) ?? asRecord(asRecord(response.x_groq)?.usage)
}

/**
 * Normalize Groq's usage to the core `TokenUsage`. Cached prompt tokens are a
 * subset of Groq's `prompt_tokens`; they are reported separately so the
 * consumer's context and cost math does not count them twice.
 *
 * @param usage - Groq's usage object, when the response carried one.
 * @returns The token usage.
 */
function toTokenUsage(usage: WireObject | undefined): TokenUsage {
  const cached = numberOr0(asRecord(usage?.prompt_tokens_details)?.cached_tokens)
  const reasoning = asRecord(usage?.completion_tokens_details)?.reasoning_tokens
  return {
    inputTokens: Math.max(0, numberOr0(usage?.prompt_tokens) - cached),
    outputTokens: numberOr0(usage?.completion_tokens),
    ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
    cacheReadInputTokens: cached,
  }
}

/**
 * Record what the response says about itself: its id, the model that
 * answered, and Groq's request id when no header carried one.
 *
 * @param response - A completion or a stream chunk.
 * @param meta - The call's metadata, updated in place.
 */
function recordIdentity(response: WireObject, meta: ProviderResponseMeta): void {
  const responseId = asText(response.id)
  if (responseId) meta.responseId = responseId
  const model = asText(response.model)
  if (model) meta.model = model
  const groqRequestId = asText(asRecord(response.x_groq)?.id)
  if (!meta.traceId && groqRequestId) meta.traceId = groqRequestId
}

/**
 * The model's reasoning text on a message or delta: Groq's `reasoning` field,
 * or the `reasoning_content` name gateways in front of Groq commonly use.
 *
 * @param message - The message or delta.
 * @returns The reasoning, or `undefined` when there is none.
 */
function reasoningOf(message: WireObject): string | undefined {
  return asText(message.reasoning) ?? asText(message.reasoning_content)
}

/**
 * Parse a tool call's accumulated JSON arguments.
 *
 * @param argsJson - The arguments text.
 * @returns The parsed input, or an empty object when the text is empty or malformed.
 */
function parseToolInput(argsJson: string): unknown {
  if (!argsJson) return {}
  try {
    return JSON.parse(argsJson) as unknown
  } catch (error) {
    logger.debug('Groq tool call arguments were not valid JSON', { error })
    return {}
  }
}

/**
 * The `error` event for an error carried inside a 2xx body or a stream chunk.
 *
 * @param error - The `error` value from the wire: an object, or Groq's `x_groq.error` string.
 * @returns The `error` ChatEvent to yield.
 */
function embeddedErrorEvent(error: unknown): ChatEvent {
  const fields = asRecord(error)
  const code = asText(fields?.code) ?? asText(fields?.type)
  const message = asText(fields?.message) ?? asText(error)
  trackGroqFailure('chat', 'GroqStreamError', code)
  logger.error('Groq sent an error inside a successful response', { code, message })
  return streamErrorEvent(`${code ?? ''} ${message ?? ''}`)
}

/**
 * The `error` event for a 2xx body that is not a chat completion.
 *
 * @returns The `error` ChatEvent to yield.
 */
function invalidResponseEvent(): ChatEvent {
  trackGroqFailure('chat', 'GroqInvalidResponse')
  logger.error('Groq returned a success body that is not a chat completion')
  return apiErrorEvent()
}

/**
 * Parse a non-streaming `POST /chat/completions` response.
 *
 * @param data - The parsed JSON response body.
 * @param meta - The call's metadata, completed here and reported on `done`.
 * @yields {ChatEvent} Thinking, text and tool-use events, then `done` (or `error`).
 */
export function* parseCompletion(data: unknown, meta: ProviderResponseMeta): Iterable<ChatEvent> {
  const completion = asRecord(data) ?? {}
  recordIdentity(completion, meta)

  if (completion.error) {
    yield embeddedErrorEvent(completion.error)
    return
  }
  // A 2xx body with no choices is not a reply (a gateway's own document).
  // Reporting it as `done` would hand the caller an empty answer as a success.
  if (!Array.isArray(completion.choices)) {
    yield invalidResponseEvent()
    return
  }

  const message = asRecord(asRecord(completion.choices[0])?.message) ?? {}
  const reasoning = reasoningOf(message)
  if (reasoning) yield { type: 'thinking', content: reasoning }
  const content = asText(message.content)
  if (content) yield { type: 'text', content }

  for (const entry of asList(message.tool_calls)) {
    const call = asRecord(entry) ?? {}
    const fn = asRecord(call.function)
    yield {
      type: 'tool_use',
      id: asText(call.id) ?? `call_${randomUUID()}`,
      name: asText(fn?.name) ?? '',
      input: parseToolInput(asText(fn?.arguments) ?? ''),
    }
  }

  yield { type: 'done', usage: toTokenUsage(usageOf(completion)), provider: meta }
}

/**
 * Turn one stream delta's tool calls into progress events, accumulating the
 * arguments until the stream ends.
 *
 * @param toolCalls - The delta's `tool_calls`.
 * @param state - The stream's state.
 * @yields {ChatEvent} `tool_use_start` once per call, then `tool_input_delta` per argument chunk.
 */
function* readToolCallDeltas(toolCalls: unknown[], state: StreamState): Iterable<ChatEvent> {
  for (const entry of toolCalls) {
    const call = asRecord(entry)
    if (!call) continue
    const index = numberOr0(call.index)
    const pending = state.pendingTools.get(index) ?? {
      id: '',
      name: '',
      argsJson: '',
      started: false,
    }
    state.pendingTools.set(index, pending)

    const fn = asRecord(call.function)
    pending.id = asText(call.id) ?? pending.id
    pending.name = asText(fn?.name) ?? pending.name

    // Surface the tool call as soon as its id and name are known, before the
    // arguments finish streaming, so the client shows activity immediately.
    if (!pending.started && pending.id && pending.name) {
      pending.started = true
      yield { type: 'tool_use_start', id: pending.id, name: pending.name }
    }
    const chunk = asText(fn?.arguments)
    if (chunk) {
      pending.argsJson += chunk
      // Real progress for the consumer's stream timeout and live counter. The
      // raw chunk rides along for server-side display fields only.
      yield { type: 'tool_input_delta', id: pending.id, chars: chunk.length, text: chunk }
    }
  }
}

/**
 * Process complete SSE lines from Groq's chat completion stream.
 *
 * @param lines - The lines to parse.
 * @param state - The stream's state.
 * @param meta - The call's metadata, updated in place.
 * @yields {ChatEvent} Thinking, text and tool progress events, or `error`.
 */
function* readStreamLines(
  lines: string[],
  state: StreamState,
  meta: ProviderResponseMeta,
): Iterable<ChatEvent> {
  for (const line of lines) {
    if (!line.startsWith('data:')) continue
    const json = line.slice(5).trim()
    if (!json || json === '[DONE]') continue

    let parsed: unknown
    try {
      parsed = JSON.parse(json)
    } catch (error) {
      logger.debug('Skipping malformed Groq SSE JSON line', { error })
      continue
    }
    const chunk = asRecord(parsed)
    if (!chunk) continue
    recordIdentity(chunk, meta)

    // A failure after the stream opened arrives as a chunk: an `error` object,
    // or Groq's `x_groq.error` string when it stops a stream early. Either
    // means the turn was cut short, so it must not read as a completed reply.
    const streamError = chunk.error ?? asRecord(chunk.x_groq)?.error
    if (streamError) {
      yield embeddedErrorEvent(streamError)
      return
    }

    for (const choice of asList(chunk.choices)) {
      const delta = asRecord(asRecord(choice)?.delta)
      if (!delta) continue
      const reasoning = reasoningOf(delta)
      if (reasoning) yield { type: 'thinking', content: reasoning }
      const content = asText(delta.content)
      if (content) yield { type: 'text', content }
      yield* readToolCallDeltas(asList(delta.tool_calls), state)
    }

    state.usage = usageOf(chunk) ?? state.usage
  }
}

/**
 * Parse a streaming SSE response from `POST /chat/completions`.
 *
 * @param response - The fetch Response whose body is an SSE stream.
 * @param meta - The call's metadata, completed here and reported on `done`.
 * @yields {ChatEvent} Incremental thinking, text, tool and keep-alive events, then `done` (or `error`).
 */
export async function* parseStream(
  response: Response,
  meta: ProviderResponseMeta,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    trackGroqFailure('chat', 'GroqInvalidResponse')
    yield {
      type: 'error',
      message: 'No response body from Groq.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new TextDecoder()
  const state: StreamState = { usage: undefined, pendingTools: new Map() }
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let yielded = false
      for (const event of readStreamLines(lines, state, meta)) {
        yielded = true
        yield event
        // The turn was cut short: stop here, with no trailing `done`.
        if (event.type === 'error') return
      }
      // Data arrived but produced no event (a comment line, an empty delta, a
      // usage-only chunk). The stream is alive: say so, so the consumer's
      // inter-event timeout does not fire mid-generation.
      if (!yielded) yield { type: 'keep_alive' }
    }
    if (buffer.trim()) {
      for (const event of readStreamLines([buffer], state, meta)) {
        yield event
        if (event.type === 'error') return
      }
    }

    for (const tool of state.pendingTools.values()) {
      yield {
        type: 'tool_use',
        id: tool.id || `call_${randomUUID()}`,
        name: tool.name,
        input: parseToolInput(tool.argsJson),
      }
    }
    state.pendingTools.clear()
  } finally {
    // Cancel the body whenever this generator stops before the stream is
    // exhausted (an error event, a consumer that stops iterating): an unread
    // body holds its connection out of the pool. Cancel is a no-op on an
    // exhausted stream and best-effort otherwise.
    try {
      await reader.cancel()
    } catch (_error) {
      // Intentional: the body may already be destroyed by an abort or a reset
      // connection. The lock release below still runs.
    }
    reader.releaseLock()
  }

  yield { type: 'done', usage: toTokenUsage(state.usage), provider: meta }
}
