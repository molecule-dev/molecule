/**
 * MiniMax Responses API (`/v1/responses`) wire format: request building and
 * response parsing for {@link MiniMaxAIProvider}.
 *
 * Why this transport exists alongside `/v1/chat/completions`: MiniMax serves
 * its only server-side tool — `web_search` (Beta) — exclusively on the
 * Responses API (https://platform.minimax.io/docs/guides/server-tools.md:
 * "Interface: Anthropic Messages API ... OpenAI Responses API (/v1/responses)",
 * declared as `{"type": "web_search"}` in `tools`). The chat-completions
 * endpoint has no web search. Verified live 2026-12-06 on api.minimax.io with
 * `minimax-m4` and `minimax-m3.1-flash`: the tool makes the model search
 * server-side, and each search comes back as a `web_search_call` output item
 * (the usage object carries NO search count — searches are metered by counting
 * those items, the same signal the OpenAI bond counts; MiniMax prices web
 * search at "$0.01 / request",
 * https://platform.minimax.io/docs/pricing/overview, "Server Tools").
 *
 * Requests are stateless: MiniMax does not store responses — `store` is
 * "not supported in requests. If passed, it will be ignored, and the response
 * always returns `false`" (vendor OpenAPI,
 * https://platform.minimax.io/docs/api-reference/responses-create.md; also
 * observed live) — so the full conversation is sent each time, as with
 * chat/completions. A prior tool call is replayed as a `function_call` item
 * rebuilt from its `tool_use` block and its result as a `function_call_output`
 * item, in block order. Reasoning and `web_search_call` items are NOT
 * replayed: live 2026-12-06 (minimax-m3.1-flash), a follow-up turn that
 * replayed only the function call + its output answered correctly and did NOT
 * repeat the identical tool call, so replaying them buys nothing (OpenAI's
 * path replays them only because there the model looped without them —
 * MiniMax does not). `previous_response_id` is never sent (ignored upstream
 * per the vendor's OpenAPI spec).
 *
 * @module
 */

import type {
  AITool,
  ChatEvent,
  ChatMessage,
  ChatParams,
  ContentBlock,
  ProviderResponseMeta,
  ServerTool,
  TokenUsage,
} from '@molecule/api-ai'
import { getLogger } from '@molecule/api-bond'

const logger = getLogger()

/** Usage object as reported on a MiniMax Responses API `response`. */
interface ResponsesUsage {
  input_tokens?: number
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number | null } | null
  input_tokens_details?: { cached_tokens?: number } | null
}

/**
 * Build the request body for `POST {baseUrl}/v1/responses`.
 *
 * Only fields verified accepted on the live endpoint (2026-12-06, each one
 * sent alone on minimax-m3.1-flash) and needed here are sent: `store: false`
 * (accepted verbatim; upstream ignores it — sent to make the statelessness
 * explicit), `instructions` (the system prompt), `reasoning.effort`
 * (`low|medium|high|xhigh|max`; `none` is a 400 on the M4 / M3.1-Flash lines),
 * `metadata` (echoed verbatim in the response envelope, so it carries the
 * request's identity back), and `user` for abuse attribution (accepted live;
 * MiniMax echoes nothing from it). `temperature` is NOT sent — the vendor
 * documents it as fixed at 1 with any passed value having no effect.
 *
 * @param params - The caller's chat parameters.
 * @param model - The resolved model id.
 * @param maxTokens - The resolved output-token limit.
 * @param useStream - Whether to request an SSE stream.
 * @param requestId - The call's correlation id, sent as `metadata.mol_request_id`.
 * @returns The JSON request body.
 */
export function buildResponsesBody(
  params: ChatParams,
  model: string,
  maxTokens: number,
  useStream: boolean,
  requestId: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    // Provider-native tunables first, so the structural fields below win.
    ...(params.extraBody ?? {}),
    // Abuse attribution (see ChatParams.endUserId): the same opaque per-user
    // hash the chat-completions path sends as `user`. Accepted live 2026-12-06
    // (200); the vendor documents no Responses equivalent of it, and the
    // response echoes nothing from it, so the identity check below cannot fire
    // on it here.
    ...(params.endUserId ? { user: params.endUserId } : {}),
    model,
    input: formatResponsesInput(params.messages),
    max_output_tokens: maxTokens,
    store: false,
  }
  // Per-call correlation (see ChatParams.requestId): MiniMax echoes `metadata`
  // verbatim in every response envelope (live 2026-12-06), which is what the
  // stream's identity check reads back. Caller-supplied metadata entries ride
  // along; ours wins on a key clash.
  const extraMetadata = params.extraBody?.metadata
  body.metadata = {
    ...(extraMetadata && typeof extraMetadata === 'object' && !Array.isArray(extraMetadata)
      ? (extraMetadata as Record<string, unknown>)
      : {}),
    mol_request_id: requestId,
  }
  if (params.system) body.instructions = params.system
  if (params.thinking?.effort) body.reasoning = { effort: params.thinking.effort }

  const tools = formatResponsesTools(params.tools ?? [], params.serverTools ?? [])
  if (tools.length > 0) {
    body.tools = tools
    if (params.toolChoice === 'required') {
      body.tool_choice = 'required'
    } else if (typeof params.toolChoice === 'object' && params.toolChoice?.type === 'tool') {
      body.tool_choice = { type: 'function', name: params.toolChoice.name }
    }
  }
  if (useStream) body.stream = true
  return body
}

/**
 * Convert `ChatMessage`s to Responses API input items. Text and images become
 * message items; `tool_use` blocks become `function_call` items and
 * `tool_result` blocks `function_call_output` items, in block order. The
 * system prompt rides as `instructions` (see {@link buildResponsesBody}) when
 * set; a `role: 'system'` message inside `messages` is delivered in its place
 * in the conversation as a system input item — never dropped or deduplicated.
 *
 * @param messages - The conversation.
 * @returns The `input` array.
 */
export function formatResponsesInput(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content })
      continue
    }

    // Consecutive content parts collect into one message item; a tool block
    // flushes them first so the item order matches the block order.
    let parts: Array<Record<string, unknown>> = []
    const flush = (): void => {
      if (parts.length === 0) return
      out.push({ role: m.role, content: parts })
      parts = []
    }
    for (const block of m.content as ContentBlock[]) {
      switch (block.type) {
        case 'tool_use':
          flush()
          out.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          })
          break
        case 'tool_result':
          flush()
          out.push({
            type: 'function_call_output',
            call_id: block.tool_use_id,
            output:
              typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
          })
          break
        default:
          parts.push(formatResponsesPart(block, m.role))
      }
    }
    flush()
  }
  return out
}

/**
 * Map a content-part block to a Responses API content part. Assistant text is
 * `output_text`; everything the user sends is an `input_*` part. Document,
 * audio, and video blocks become the same visible text placeholder the
 * chat-completions path sends for them.
 *
 * @param block - A text/image/document/audio/video block.
 * @param role - The role of the message the block belongs to.
 * @returns The content part.
 */
function formatResponsesPart(block: ContentBlock, role: string): Record<string, unknown> {
  const textType = role === 'assistant' ? 'output_text' : 'input_text'
  switch (block.type) {
    case 'text':
      return { type: textType, text: block.text }
    case 'image':
      return { type: 'input_image', image_url: `data:${block.mediaType};base64,${block.data}` }
    case 'document':
    case 'audio':
    case 'video':
      return {
        type: textType,
        text: `[${block.type[0].toUpperCase()}${block.type.slice(1)} attachment (${block.mediaType}) — not supported by this provider]`,
      }
    default:
      return { type: textType, text: '' }
  }
}

/**
 * Convert function tools and provider-native server tools to the Responses
 * API `tools` array.
 *
 * Function tools set `strict: false` explicitly (accepted live 2026-12-06):
 * callers' schemas use optional properties and omit
 * `additionalProperties: false`. Server tools are forwarded as
 * `{ type, ...config }`; the abstract `name` field is dropped because
 * MiniMax's built-in tools are identified by `type`
 * (`{"type":"web_search","name":"web_search"}` → `{"type":"web_search"}`,
 * the vendor-documented form).
 *
 * @param tools - Function tools executed by the caller.
 * @param serverTools - Tools the provider executes (e.g. `{ type: 'web_search' }`).
 * @returns The `tools` array.
 */
export function formatResponsesTools(
  tools: AITool[],
  serverTools: ServerTool[],
): Array<Record<string, unknown>> {
  return [
    ...tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    })),
    ...serverTools.map(({ name: _name, ...config }) => config),
  ]
}

/**
 * Normalize Responses API usage to `TokenUsage`. `input_tokens` includes the
 * cached tokens; they are reported separately and subtracted, matching this
 * package's chat-completions semantics. MiniMax reports NO search count in
 * usage — `webSearchRequests` comes from counting the response's
 * `web_search_call` items (see the module docs), and is only present when at
 * least one ran.
 *
 * @param usage - The `usage` object of a completed response.
 * @param webSearchCalls - The number of `web_search_call` items in the response.
 * @returns The normalized usage.
 */
export function responsesUsage(
  usage: ResponsesUsage | undefined | null,
  webSearchCalls = 0,
): TokenUsage {
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0
  const reasoning = usage?.output_tokens_details?.reasoning_tokens
  return {
    inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cached),
    outputTokens: usage?.output_tokens ?? 0,
    ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
    cacheReadInputTokens: cached,
    ...(webSearchCalls > 0 ? { webSearchRequests: webSearchCalls } : {}),
  }
}

/**
 * Parse a function-call argument string, falling back to `{}` when malformed.
 *
 * @param args - The JSON argument string.
 * @returns The parsed input.
 */
function parseArgs(args: string | undefined): unknown {
  try {
    return args ? JSON.parse(args) : {}
  } catch (_error) {
    // Best-effort: malformed tool-call arguments are unusable; fall back to empty object.
    return {}
  }
}

/**
 * Map a mid-stream error's code/type/message to the client-facing `error`
 * event — the same mapping the chat-completions path applies.
 *
 * @param detail - The upstream error's code/type and message, joined.
 * @returns The `error` ChatEvent to yield.
 */
function streamErrorEvent(detail: string): ChatEvent {
  const message = /overload|capacity|503|529/i.test(detail)
    ? 'AI service is temporarily overloaded. Please try again in a moment.'
    : /rate.?limit|429|quota/i.test(detail)
      ? 'AI rate limit exceeded. Please try again shortly.'
      : 'AI service error. Please try again.'
  return { type: 'error', message, errorKey: 'ai.error.apiError' }
}

/**
 * Parse a non-streaming `/v1/responses` result.
 *
 * @param data - The parsed JSON response body.
 * @yields {ChatEvent} Thinking, text, tool-use, and done events.
 */
export function* parseResponsesNonStreaming(data: Record<string, unknown>): Iterable<ChatEvent> {
  const output = (data.output as Array<Record<string, unknown>> | undefined) ?? []
  let webSearchCalls = 0
  for (const item of output) {
    if (item.type === 'web_search_call') webSearchCalls++
    if (item.type === 'reasoning') {
      // Reasoning reaches the caller as thinking events, the same convention
      // as this package's chat-completions path (reasoning_content → thinking).
      for (const part of (item.content as Array<Record<string, unknown>> | undefined) ?? []) {
        if (
          part.type === 'reasoning_text' &&
          typeof part.text === 'string' &&
          part.text.length > 0
        ) {
          yield { type: 'thinking', content: part.text }
        }
      }
    } else if (item.type === 'message') {
      for (const part of (item.content as Array<Record<string, unknown>> | undefined) ?? []) {
        if (part.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0) {
          yield { type: 'text', content: part.text }
        }
      }
    } else if (item.type === 'function_call') {
      yield {
        type: 'tool_use',
        id: String(item.call_id ?? ''),
        name: String(item.name ?? ''),
        input: parseArgs(item.arguments as string | undefined),
      }
    }
  }
  yield {
    type: 'done',
    usage: responsesUsage(data.usage as ResponsesUsage | undefined, webSearchCalls),
  }
}

/**
 * Parse a streaming SSE response from `/v1/responses`.
 *
 * Event types observed live 2026-12-06 (minimax-m4 + minimax-m3.1-flash):
 * lifecycle `response.created` / `response.in_progress` /
 * `response.completed` / `response.incomplete`; reasoning
 * `response.reasoning_text.delta` / `.done`; text
 * `response.output_text.delta` / `.done` (plus `.annotation.added`
 * citations); searches `response.output_item.added` with a
 * `web_search_call` item, `response.web_search_call.in_progress` /
 * `.searching` / `.completed`; function calls `response.output_item.added`
 * with a `function_call` item and `response.function_call_arguments.delta` /
 * `.done`. `response.failed` and a bare `error` event are the vendor's
 * in-stream failure shapes (documented `status: "failed"` with
 * `error: {code, message}`; not reproducible on demand live — handled with
 * the same mapping as every other failure).
 *
 * @param response - The fetch Response whose body is an SSE stream.
 * @param meta - The call's response metadata, recorded as the stream names the
 *   reply (and whose request id a host-echoed one is checked against).
 * @param endUserId - The request's abuse-attribution id, checked against a
 *   host-echoed user identity (see the identity check below).
 * @yields {ChatEvent} Thinking, text, tool-call progress, tool-use, keep-alive,
 *   usage-snapshot, and done/error events.
 */
export async function* parseResponsesStream(
  response: Response,
  meta?: ProviderResponseMeta,
  endUserId?: string,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    yield {
      type: 'error',
      message: 'No response body from MiniMax.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let usage: TokenUsage | null = null
  /** Function calls in progress, keyed by output item id. */
  const calls = new Map<string, { callId: string; name: string }>()
  /**
   * `web_search_call` items started — MiniMax bills each one ($0.01 / request,
   * vendor pricing page). Counted when the call starts so a stream cut
   * mid-search still meters it.
   */
  let webSearchCalls = 0

  /**
   * Turn one SSE data payload into zero or more ChatEvents.
   *
   * @param json - The `data:` payload.
   * @yields {ChatEvent}
   */
  function* handle(json: string): Iterable<ChatEvent> {
    let event: Record<string, unknown>
    try {
      event = JSON.parse(json) as Record<string, unknown>
    } catch (error) {
      logger.debug('Skipping malformed MiniMax Responses SSE JSON line', { json, error })
      return
    }
    // The reply's own identity: the Responses stream carries it on the
    // container event (`response.created` / `response.completed`), whose
    // `response.metadata` echoes the request's `metadata` verbatim (live).
    const envelope = event.response as
      { id?: unknown; model?: unknown; user?: unknown; metadata?: unknown } | undefined
    if (meta) {
      if (typeof envelope?.id === 'string') meta.responseId = envelope.id
      if (typeof envelope?.model === 'string') meta.model = envelope.model
    }
    // The request's identity verified against whatever the host echoes back —
    // a reply carrying somebody else's identity is not ours to stream on
    // (2026-10-16 a conversation was handed a complete foreign completion and
    // nothing could tell). The echo MiniMax actually returns is the response
    // envelope's `metadata.mol_request_id` (the value this transport sends);
    // the fields compatible hosts might echo (`user`, top-level
    // `request_id`) are read the same way. The check only fires when BOTH
    // sides are present, so a host that echoes nothing is unaffected.
    const echoedUser = typeof envelope?.user === 'string' ? envelope.user : undefined
    const metadata =
      envelope?.metadata &&
      typeof envelope.metadata === 'object' &&
      !Array.isArray(envelope.metadata)
        ? (envelope.metadata as Record<string, unknown>)
        : undefined
    const echoedMolRequest =
      typeof metadata?.mol_request_id === 'string' ? metadata.mol_request_id : undefined
    const echoedRequest =
      echoedMolRequest ??
      (typeof event.request_id === 'string'
        ? event.request_id
        : typeof event.requestId === 'string'
          ? event.requestId
          : undefined)
    const wrongUser =
      echoedUser !== undefined && endUserId !== undefined && echoedUser !== endUserId
    const wrongRequest =
      echoedRequest !== undefined &&
      meta?.requestId !== undefined &&
      echoedRequest !== meta.requestId
    if (wrongUser || wrongRequest) {
      logger.error('Provider echoed a different identity — this reply is not ours', {
        requestId: meta?.requestId,
        echoedUser: wrongUser ? echoedUser : undefined,
        echoedRequestId: wrongRequest ? echoedRequest : undefined,
        responseId: meta?.responseId,
        traceId: meta?.traceId,
      })
      yield {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      }
      return
    }
    const item = event.item as Record<string, unknown> | undefined
    switch (event.type) {
      case 'response.reasoning_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield { type: 'thinking', content: event.delta }
        }
        return
      case 'response.output_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield { type: 'text', content: event.delta }
        }
        return
      case 'response.output_item.added':
        if (item?.type === 'web_search_call') {
          webSearchCalls++
          // Metering snapshot: the search is billed even if the turn is cut.
          // The consumer books the LATEST snapshot, so carry forward the real
          // token counts this stream has already reported (its only usage
          // source is the terminal `response.completed` /
          // `response.incomplete` event) instead of overwriting them with
          // zeros; before any terminal usage has arrived, zeros are the only
          // counts that exist to report beside the search count.
          yield {
            type: 'usage',
            usage: usage
              ? { ...usage, webSearchRequests: webSearchCalls }
              : { inputTokens: 0, outputTokens: 0, webSearchRequests: webSearchCalls },
          }
        } else if (item?.type === 'function_call') {
          const callId = String(item.call_id ?? '')
          const name = String(item.name ?? '')
          calls.set(String(item.id ?? ''), { callId, name })
          yield { type: 'tool_use_start', id: callId, name }
        }
        return
      case 'response.function_call_arguments.delta': {
        const call = calls.get(String(event.item_id ?? ''))
        if (call && typeof event.delta === 'string') {
          yield {
            type: 'tool_input_delta',
            id: call.callId,
            chars: event.delta.length,
            text: event.delta,
          }
        }
        return
      }
      case 'response.output_item.done':
        if (item?.type === 'function_call') {
          calls.delete(String(item.id ?? ''))
          yield {
            type: 'tool_use',
            id: String(item.call_id ?? ''),
            name: String(item.name ?? ''),
            input: parseArgs(item.arguments as string | undefined),
          }
        }
        return
      case 'response.completed':
      case 'response.incomplete': {
        const res = event.response as { usage?: ResponsesUsage; incomplete_details?: unknown }
        usage = responsesUsage(res?.usage, webSearchCalls)
        if (event.type === 'response.incomplete') {
          logger.warn('MiniMax response incomplete', { details: res?.incomplete_details })
        }
        return
      }
      case 'response.failed':
      case 'error': {
        const err = (
          event.type === 'error'
            ? event
            : ((event.response as { error?: unknown } | undefined)?.error ?? {})
        ) as { message?: string; type?: string; code?: string }
        logger.error('MiniMax Responses streaming error event', {
          type: err.type,
          code: err.code,
          message: err.message,
        })
        yield streamErrorEvent(`${err.code ?? err.type ?? ''} ${err.message ?? ''}`)
        return
      }
      default:
      // Lifecycle, reasoning-done, citation, and server-tool progress events
      // carry nothing to forward; the caller yields keep_alive for them.
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      let yielded = false
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        for (const event of handle(line.slice(6).trim())) {
          yielded = true
          yield event
          // A truncated turn must not fall through to a successful `done`.
          if (event.type === 'error') return
        }
      }
      if (!yielded) yield { type: 'keep_alive' }
    }
    if (buffer.startsWith('data: ')) {
      for (const event of handle(buffer.slice(6).trim())) {
        yield event
        if (event.type === 'error') return
      }
    }
  } finally {
    // Cancel the body whenever this generator stops before the stream is
    // exhausted — a mid-stream error event or a consumer that stops iterating.
    // A live-but-unread body holds its connection out of the pool until GC
    // reclaims it. Cancel is a no-op on an exhausted stream, and best-effort
    // overall: a body already destroyed by a caller abort or a connection
    // reset must not turn cleanup into a secondary failure.
    try {
      await reader.cancel()
    } catch (_error) {
      // Best-effort release only — the body may already be destroyed, or the
      // transport may not expose cancel; the lock release below still runs.
    }
    reader.releaseLock()
  }

  if (!usage) {
    // The stream ended without response.completed / response.incomplete: the
    // connection was cut, so the turn is truncated, not finished.
    logger.error('MiniMax Responses stream ended without a terminal event')
    yield {
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    }
    return
  }
  yield { type: 'done', usage, ...(meta ? { provider: meta } : {}) }
}
