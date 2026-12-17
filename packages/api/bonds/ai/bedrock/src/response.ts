/**
 * Turns Converse responses and ConverseStream event streams into
 * `@molecule/api-ai` chat events.
 *
 * @module
 */

import type { ChatEvent, ProviderResponseMeta, TokenUsage } from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

import { BedrockEventStreamError } from './errors.js'
import { EventStreamDecoder, type EventStreamMessage } from './eventstream.js'
import { BEDROCK_REASONING_SIGNATURE_PREFIX } from './request.js'
import { trackBedrockFailure } from './transport.js'
import { apiErrorEvent, isRecord, streamErrorEvent } from './utilities.js'

const logger = getLogger()

/** Stop reasons that mean the reply was cut or replaced, logged for the operator. */
const NOTABLE_STOP_REASONS = new Set([
  'guardrail_intervened',
  'content_filtered',
  'malformed_model_output',
  'malformed_tool_use',
  'model_context_window_exceeded',
])

/** The ConverseStream event types whose payloads the bond reads. */
const CONTENT_EVENTS = new Set([
  'contentBlockStart',
  'contentBlockDelta',
  'contentBlockStop',
  'messageStop',
  'metadata',
])

/** What the parsers need to know about the call. */
export interface ConverseResponseContext {
  /** The call's identity, reported on `done` (the trace id is filled in from the response). */
  meta: ProviderResponseMeta
  /** The operation recorded in failure telemetry. */
  operation: string
}

/** A tool call whose input is still streaming. */
interface PendingTool {
  /** The tool-use id. */
  id: string
  /** The tool name. */
  name: string
  /** The input JSON received so far. */
  json: string
  /** A provider-side (server) tool, executed by Bedrock — never surfaced to the caller to execute. */
  server: boolean
}

/** Mutable state of one ConverseStream parse. */
interface StreamState {
  /** Tool calls by content block index. */
  tools: Map<number, PendingTool>
  /** The signature of the turn's reasoning, attached to its tool calls. */
  reasoningSignature?: string
  /** The latest usage from a `metadata` event. */
  usage?: TokenUsage
  /** Whether `messageStop` arrived — a stream without one was cut short. */
  stopped: boolean
}

/**
 * A non-negative finite number, or `undefined`.
 *
 * @param value - The wire value.
 * @returns The number, or `undefined`.
 */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Map Converse token usage to `TokenUsage`. Bedrock's `inputTokens` already
 * excludes cache reads and writes, which are reported separately.
 *
 * @param usage - The wire `usage` object.
 * @returns The token usage; zeros when the response carried none.
 */
export function toTokenUsage(usage: unknown): TokenUsage {
  const wire = isRecord(usage) ? usage : {}
  const cacheRead = count(wire.cacheReadInputTokens)
  const cacheWrite = count(wire.cacheWriteInputTokens)
  return {
    inputTokens: count(wire.inputTokens) ?? 0,
    outputTokens: count(wire.outputTokens) ?? 0,
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite } : {}),
  }
}

/**
 * The `signature` field for a tool call made after signed reasoning.
 *
 * @param reasoningSignature - The reasoning signature, if any.
 * @returns The field to spread into the `tool_use` event.
 */
function signatureField(reasoningSignature: string | undefined): { signature?: string } {
  return reasoningSignature
    ? { signature: `${BEDROCK_REASONING_SIGNATURE_PREFIX}${reasoningSignature}` }
    : {}
}

/**
 * A string field, or `''`.
 *
 * @param value - The wire value.
 * @returns The string.
 */
function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Log a stop reason that means the reply was cut or replaced.
 *
 * @param stopReason - The wire stop reason.
 * @param meta - The call's identity.
 */
function noteStopReason(stopReason: unknown, meta: ProviderResponseMeta): void {
  if (typeof stopReason === 'string' && NOTABLE_STOP_REASONS.has(stopReason)) {
    logger.warn('Amazon Bedrock ended the reply early', { stopReason, requestId: meta.requestId })
  }
}

/**
 * Parse a non-streaming Converse response.
 *
 * @param data - The parsed JSON body.
 * @param context - The call's identity and telemetry operation.
 * @yields {ChatEvent} Thinking, text and tool-use events in content order, then `done` (or `error` for a body without `output.message.content`).
 */
export function* parseConverseResponse(
  data: unknown,
  context: ConverseResponseContext,
): Iterable<ChatEvent> {
  const output = isRecord(data) && isRecord(data.output) ? data.output : undefined
  const message = output && isRecord(output.message) ? output.message : undefined
  if (!isRecord(data) || !message || !Array.isArray(message.content)) {
    trackBedrockFailure(context.operation, 'BedrockMalformedResponse')
    logger.error('Amazon Bedrock returned a success body without output.message.content', {
      requestId: context.meta.requestId,
    })
    yield apiErrorEvent()
    return
  }

  let reasoningSignature: string | undefined
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (typeof block.text === 'string') {
      if (block.text) yield { type: 'text', content: block.text }
    } else if (isRecord(block.reasoningContent)) {
      const reasoning = block.reasoningContent.reasoningText
      if (isRecord(reasoning)) {
        if (text(reasoning.text)) yield { type: 'thinking', content: text(reasoning.text) }
        if (text(reasoning.signature)) reasoningSignature = text(reasoning.signature)
      }
    } else if (isRecord(block.toolUse)) {
      const toolUse = block.toolUse
      // A server tool (run by Bedrock itself) is not the caller's to execute.
      if (toolUse.type === 'server_tool_use') continue
      yield {
        type: 'tool_use',
        id: text(toolUse.toolUseId),
        name: text(toolUse.name),
        input: isRecord(toolUse.input) ? toolUse.input : {},
        ...signatureField(reasoningSignature),
      }
    }
  }
  noteStopReason(data.stopReason, context.meta)
  yield { type: 'done', usage: toTokenUsage(data.usage), provider: context.meta }
}

/**
 * A header's string value.
 *
 * @param message - The EventStream message.
 * @param name - The header name.
 * @returns The value, or `undefined` when absent or not a string.
 */
function header(message: EventStreamMessage, name: string): string | undefined {
  const value = message.headers[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * Parse an event's JSON payload.
 *
 * @param message - The EventStream message.
 * @returns The payload object.
 * @throws {BedrockEventStreamError} When the payload is not a JSON object.
 */
function eventPayload(message: EventStreamMessage): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(message.payload))
  } catch (_error) {
    // Intentional: rethrown below as the stream-format error it is.
    parsed = undefined
  }
  if (!isRecord(parsed)) {
    throw new BedrockEventStreamError(
      `ConverseStream ${header(message, ':event-type') ?? 'event'} payload is not a JSON object`,
    )
  }
  return parsed
}

/**
 * Finish a streamed tool call: parse its input and build the event.
 *
 * @param tool - The tool call.
 * @param state - The stream state (for the reasoning signature).
 * @returns The `tool_use` event.
 */
function finishTool(tool: PendingTool, state: StreamState): ChatEvent {
  let input: unknown = {}
  if (tool.json) {
    try {
      const parsed: unknown = JSON.parse(tool.json)
      input = isRecord(parsed) ? parsed : {}
    } catch (error) {
      logger.warn('Amazon Bedrock streamed malformed tool input; using an empty object', {
        tool: tool.name,
        error,
      })
    }
  }
  return {
    type: 'tool_use',
    id: tool.id,
    name: tool.name,
    input,
    ...signatureField(state.reasoningSignature),
  }
}

/**
 * Turn one ConverseStream message into chat events.
 *
 * @param message - The decoded EventStream message.
 * @param state - The stream state.
 * @param context - The call's identity and telemetry operation.
 * @yields {ChatEvent} The events this message produces (none for bookkeeping events).
 */
function* handleStreamMessage(
  message: EventStreamMessage,
  state: StreamState,
  context: ConverseResponseContext,
): Iterable<ChatEvent> {
  const messageType = header(message, ':message-type')
  if (messageType === 'exception' || messageType === 'error') {
    const exceptionType =
      messageType === 'exception'
        ? header(message, ':exception-type')
        : header(message, ':error-code')
    let detail = header(message, ':error-message')
    if (messageType === 'exception') {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(message.payload))
        if (isRecord(parsed) && typeof parsed.message === 'string') detail = parsed.message
      } catch (_error) {
        // Intentional: the exception type alone classifies the failure.
      }
    }
    const name = exceptionType
      ? `BedrockStream${exceptionType.charAt(0).toUpperCase()}${exceptionType.slice(1)}`
      : 'BedrockStreamError'
    trackBedrockFailure(context.operation, name)
    logger.error('Amazon Bedrock reported an error mid-stream', {
      exceptionType,
      detail,
      requestId: context.meta.requestId,
      traceId: context.meta.traceId,
    })
    yield streamErrorEvent(exceptionType)
    return
  }
  // Only `event` frames carry content; anything else is ignored (and counted
  // as liveness by the read loop).
  if (messageType !== 'event') return

  const eventType = header(message, ':event-type')
  // `messageStart` and event types this bond does not use carry no content;
  // their payloads are not read, so an unfamiliar event cannot break a stream.
  if (eventType === undefined || !CONTENT_EVENTS.has(eventType)) return
  const payload = eventPayload(message)
  const index = typeof payload.contentBlockIndex === 'number' ? payload.contentBlockIndex : -1

  switch (eventType) {
    case 'contentBlockStart': {
      const start = isRecord(payload.start) ? payload.start : undefined
      if (start && isRecord(start.toolUse)) {
        const tool: PendingTool = {
          id: text(start.toolUse.toolUseId),
          name: text(start.toolUse.name),
          json: '',
          server: start.toolUse.type === 'server_tool_use',
        }
        state.tools.set(index, tool)
        if (!tool.server) yield { type: 'tool_use_start', id: tool.id, name: tool.name }
      }
      return
    }
    case 'contentBlockDelta': {
      const delta = isRecord(payload.delta) ? payload.delta : {}
      if (typeof delta.text === 'string' && delta.text) {
        yield { type: 'text', content: delta.text }
      } else if (isRecord(delta.toolUse) && typeof delta.toolUse.input === 'string') {
        const tool = state.tools.get(index)
        const chunk = delta.toolUse.input
        if (tool) {
          tool.json += chunk
          // Progress for the consumer's live indicator and stream timeout.
          if (!tool.server && chunk) {
            yield { type: 'tool_input_delta', id: tool.id, chars: chunk.length, text: chunk }
          }
        }
      } else if (isRecord(delta.reasoningContent)) {
        const reasoning = delta.reasoningContent
        if (text(reasoning.text)) yield { type: 'thinking', content: text(reasoning.text) }
        if (text(reasoning.signature)) state.reasoningSignature = text(reasoning.signature)
      }
      return
    }
    case 'contentBlockStop': {
      const tool = state.tools.get(index)
      if (tool) {
        state.tools.delete(index)
        if (!tool.server) yield finishTool(tool, state)
      }
      return
    }
    case 'messageStop':
      state.stopped = true
      noteStopReason(payload.stopReason, context.meta)
      return
    case 'metadata':
      if (isRecord(payload.usage)) {
        state.usage = toTokenUsage(payload.usage)
        // The provider's own count, as soon as it is known (see ChatEvent.usage).
        yield { type: 'usage', usage: state.usage }
      }
      return
  }
}

/**
 * Parse a ConverseStream response body (AWS EventStream framing).
 *
 * Every network chunk that yields no other event yields `keep_alive`, so a
 * consumer's inter-event timeout never fires while a large tool input is
 * still streaming. A mid-stream exception frame ends the stream with an
 * `error` event and no `done`; so does a body that ends before `messageStop`
 * or inside a frame (a cut connection).
 *
 * @param response - The 2xx ConverseStream response.
 * @param context - The call's identity and telemetry operation.
 * @yields {ChatEvent} Text, thinking, tool and usage events, keep-alives, then `done` (or `error`).
 * @throws {BedrockEventStreamError} When the body breaks the EventStream framing.
 */
export async function* parseConverseStream(
  response: Response,
  context: ConverseResponseContext,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    trackBedrockFailure(context.operation, 'BedrockNoResponseBody')
    yield {
      type: 'error',
      message: 'No response body from Amazon Bedrock.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new EventStreamDecoder()
  const state: StreamState = { tools: new Map(), stopped: false }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      let yielded = false
      for (const message of decoder.push(value)) {
        for (const event of handleStreamMessage(message, state, context)) {
          yielded = true
          yield event
          if (event.type === 'error') return
        }
      }
      // Data arrived but produced no ChatEvent (a frame split across chunks,
      // `messageStart`, `contentBlockStop` of a text block). The model is
      // alive — signal liveness so the consumer's stream timeout re-arms.
      if (!yielded) yield { type: 'keep_alive' }
    }
  } finally {
    // Release the connection whenever this generator stops before the body is
    // exhausted (an error frame, a consumer that stops iterating). Cancel is a
    // no-op on an exhausted body and best-effort on a destroyed one.
    try {
      await reader.cancel()
    } catch (_error) {
      // Intentional: the body may already be destroyed; the lock release still runs.
    }
    reader.releaseLock()
  }

  if (decoder.bufferedBytes > 0 || !state.stopped) {
    trackBedrockFailure(context.operation, 'BedrockStreamTruncated')
    logger.error('Amazon Bedrock stream ended before the reply finished', {
      bufferedBytes: decoder.bufferedBytes,
      requestId: context.meta.requestId,
      traceId: context.meta.traceId,
    })
    yield apiErrorEvent()
    return
  }

  // A tool block Bedrock never closed still ran: surface it rather than drop it.
  for (const tool of state.tools.values()) {
    if (!tool.server) yield finishTool(tool, state)
  }
  state.tools.clear()

  yield {
    type: 'done',
    usage: state.usage ?? { inputTokens: 0, outputTokens: 0 },
    provider: context.meta,
  }
}
