/**
 * Alibaba Model Studio Responses API (`{baseUrl}/v1/responses`) wire format:
 * request building and response parsing for the Alibaba provider.
 *
 * Why this transport exists alongside `/v1/chat/completions`: on current
 * Qwen models (Qwen4 / Qwen3.8) chat-completions search (`enable_search` with
 * `search_options.search_strategy` `agent` / `agent_max`) is NOT supported —
 * the vendor documents "Not supported" and a live request (2026-12-06,
 * qwen3.8-flash and qwen4-max on dashscope-us) returns 200 but runs NO search
 * (no `x_tools` in usage; the model answers from its training cutoff). The
 * vendor documents the Responses built-in `web_search` tool as "Supported" for
 * exactly those models
 * (https://www.alibabacloud.com/help/en/model-studio/web-search), so server
 * tools can only be served through `/v1/responses`. Forwarding the abstract
 * `{type:'web_search'}` marker into the chat-completions `tools` array never
 * worked at all: the vendor answers 400 "'function' is a required property,
 * expected an object - 'tools.0'".
 *
 * Verified live 2026-12-06 (dashscope-us.aliyuncs.com/compatible-mode,
 * qwen3.7-plus unless noted):
 * - Request params accepted verbatim: `store: false` (echoed), `instructions`
 *   (honored), `reasoning.effort` (none/minimal/low/… — `none` disables
 *   thinking), `max_output_tokens`, `tool_choice: 'required'` (even with two
 *   tools), `tool_choice: {type:'function', name}` (echoed), `strict: false`
 *   on function tools, `input_image` data URLs, `user`. `include: [
 *   'reasoning.encrypted_content' ]` is accepted but IGNORED — reasoning
 *   items never carry `encrypted_content` — so it is not sent.
 * - Streaming SSE: each event is an `id:N` line, an `event:<type>` line, an
 *   `:HTTP_STATUS/200` comment and a `data:<json>` line WITHOUT a space after
 *   the colon. Ordered event types: response.created → response.in_progress →
 *   output_item.added(reasoning) → response.reasoning_text.delta* →
 *   response.reasoning_text.done → output_item.done(reasoning) →
 *   output_item.added(web_search_call) → response.web_search_call.in_progress
 *   / searching / completed (item_id only) → output_item.done(web_search_call
 *   , with action.sources) → output_item.added(function_call, call_id +
 *   arguments:'') → response.function_call_arguments.delta* →
 *   response.function_call_arguments.done → output_item.done(function_call) →
 *   output_item.added(message) → response.content_part.added →
 *   response.output_text.delta* → response.output_text.done →
 *   response.content_part.done → output_item.done(message) →
 *   response.completed. A turn can interleave these freely (a search
 *   completing after a function call was observed).
 * - The terminal `response.completed` (or `response.incomplete`) carries the
 *   usage: `input_tokens` (incl. cached + cache-written, reported separately
 *   in `input_tokens_details`), `output_tokens`,
 *   `output_tokens_details.reasoning_tokens`, and the search count in BOTH
 *   `usage.x_tools.web_search.count` and the response-level
 *   `tool_usage.web_search.num_requests` (the web-search FAQ names both;
 *   "Fields named count indicate that intent detection determined a web
 *   search was needed, not that retrieval completed", while `num_requests`
 *   "report[s] the number of search requests returned by the API" — so
 *   `num_requests` is authoritative and `x_tools` the fallback).
 * - Stateless tool conversation: `store:false` with the full conversation
 *   replayed each turn works — a prior call replayed as a `function_call`
 *   item followed by its `function_call_output` produces a final answer, no
 *   `previous_response_id` needed, and the model does NOT re-issue the tool
 *   call. Without the preceding `reasoning` and `web_search_call` items the
 *   model cannot see that it already searched and runs the search AGAIN in
 *   the follow-up turn (an extra billed search; observed live) — replaying
 *   them before the call ends the re-search (`tool_usage: {}` verified).
 *   Both items are accepted verbatim as input items. They travel in the tool
 *   call's `signature` (the provider-opaque replay token), like the OpenAI
 *   bond does.
 * - Errors: HTTP-level rejections carry TOP-LEVEL `code`/`message` (400
 *   `InvalidParameter` "Unsupported model: …", 403 `PERMISSION_DENIED` "No
 *   API-key provided." — the answer the US host gives today for models it
 *   does not serve on Responses, e.g. qwen3.8-flash / qwen4-max with this
 *   key, while the same models work on chat/completions). In-stream failures
 *   arrive as HTTP 200 plus a first `response.failed` event whose
 *   `response.error` is `{message, code}`. The vendor echoes NO `user` or
 *   `request_id` back; the identity check below still runs defensively.
 *
 * Requests are stateless (`store: false`): the full conversation is sent each
 * time. Never a `previous_response_id`.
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

import { streamErrorEvent } from './utilities.js'

const logger = getLogger()

/** Prefix marking a `tool_use.signature` that carries Responses API items to replay. */
const REPLAY_PREFIX = 'alibaba-responses-items:v1:'

/** Output item types replayed ahead of the function call they preceded. */
const REPLAYED_ITEM_TYPES = new Set(['reasoning', 'web_search_call'])

/**
 * Collects the reasoning and web search items that precede each function call
 * in a response, so they can ride on that call's `signature`.
 */
class ReplayItems {
  private items: Array<Record<string, unknown>> = []

  /**
   * Start an empty collector for one response.
   *
   * @param model - The model producing the response (reasoning is model-bound).
   */
  constructor(private readonly model: string) {}

  /**
   * Record an output item if it is one that must be replayed.
   *
   * @param item - A completed output item.
   */
  add(item: Record<string, unknown>): void {
    if (REPLAYED_ITEM_TYPES.has(String(item.type))) this.items.push(item)
  }

  /**
   * The `signature` partial for the next function call, emptying the buffer.
   *
   * @returns `{ signature }` when items preceded the call, else `{}`.
   */
  take(): { signature?: string } {
    if (this.items.length === 0) return {}
    const signature = REPLAY_PREFIX + JSON.stringify({ model: this.model, items: this.items })
    this.items = []
    return { signature }
  }
}

/**
 * The items to replay ahead of a prior tool call, decoded from its signature.
 * A signature from another provider (no prefix) yields nothing; reasoning from
 * a different model is dropped, while its web search items are kept.
 *
 * @param signature - The stored `tool_use.signature`.
 * @param model - The model this request targets.
 * @returns The items to place before the `function_call`.
 */
function replayedItems(
  signature: string | undefined,
  model: string,
): Array<Record<string, unknown>> {
  if (!signature?.startsWith(REPLAY_PREFIX)) return []
  try {
    const payload = JSON.parse(signature.slice(REPLAY_PREFIX.length)) as {
      model?: string
      items?: Array<Record<string, unknown>>
    }
    const items = Array.isArray(payload.items) ? payload.items : []
    return payload.model === model ? items : items.filter((i) => i.type !== 'reasoning')
  } catch (error) {
    logger.warn('Dropping an unreadable Alibaba replay signature', { error })
    return []
  }
}

/** Usage object as reported inside a Responses API `response`. */
interface ResponsesUsage {
  input_tokens?: number
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number | null } | null
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
  /** Older response structures carry the search count here. */
  x_tools?: { web_search?: { count?: number } }
}

/** Response-level per-tool billable counts (`tool_usage.web_search.num_requests`). */
interface ResponsesToolUsage {
  web_search?: { num_requests?: number }
}

/**
 * Normalize Responses API usage to `TokenUsage`. `input_tokens` includes the
 * cached and cache-written tokens; they are reported separately (Anthropic
 * semantics) so consumers do not double-count them, and each carries its own
 * price: a read at the cache-read price, a write at the cache-WRITE price.
 * Subtracting the written tokens without reporting them (which this function
 * did until 2026-12-07) metered an explicit cache write at nothing, while
 * Alibaba bills it at about 125% of the input price.
 *
 * The search count is the VENDOR's own report for this request —
 * `tool_usage.web_search.num_requests` first (it "report[s] the number of
 * search requests returned by the API"), then the older
 * `usage.x_tools.web_search.count`, then the `web_search_call` items counted
 * off the wire — and only when the request actually carried a server tool
 * (`reportSearch`).
 *
 * @param usage - The `usage` object of a completed response.
 * @param toolUsage - The response's top-level `tool_usage` object.
 * @param countedSearches - `web_search_call` items counted on this response.
 * @param reportSearch - Whether the request carried a server tool at all.
 * @returns The normalized usage.
 */
export function responsesUsage(
  usage: ResponsesUsage | undefined | null,
  toolUsage: ResponsesToolUsage | undefined | null,
  countedSearches: number,
  reportSearch: boolean,
): TokenUsage {
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0
  const written = usage?.input_tokens_details?.cache_write_tokens ?? 0
  const reasoning = usage?.output_tokens_details?.reasoning_tokens
  const vendorCount =
    toolUsage?.web_search?.num_requests ?? usage?.x_tools?.web_search?.count ?? undefined
  const webSearchRequests = vendorCount ?? countedSearches
  return {
    inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cached - written),
    outputTokens: usage?.output_tokens ?? 0,
    ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
    cacheReadInputTokens: cached,
    ...(written ? { cacheCreationInputTokens: written } : {}),
    ...(reportSearch && webSearchRequests > 0 ? { webSearchRequests } : {}),
  }
}

/**
 * Build the request body for `POST {baseUrl}/v1/responses`.
 *
 * Only params verified accepted on Alibaba's endpoint are sent. Deliberately
 * ABSENT, with the live evidence: `include` (accepted but ignored — reasoning
 * items never carry `encrypted_content`), `previous_response_id` (requests
 * are stateless), `enable_thinking`/`thinking_budget` (the Responses endpoint
 * has no thinking-budget param; `reasoning.effort` is the native control and
 * the vendor documents it as taking precedence).
 *
 * @param params - The caller's chat parameters.
 * @param model - The resolved model id.
 * @param maxTokens - The resolved output-token limit.
 * @param useStream - Whether to request an SSE stream.
 * @returns The JSON request body.
 */
export function buildResponsesBody(
  params: ChatParams,
  model: string,
  maxTokens: number,
  useStream: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    // Provider-native tunables first, so the structural fields below win.
    ...(params.extraBody ?? {}),
    // Abuse attribution (see ChatParams.endUserId), the same `user` field the
    // chat-completions path of this bond sends. Accepted (200 verified live);
    // Alibaba does not echo it back.
    ...(params.endUserId ? { user: params.endUserId } : {}),
    model,
    input: formatResponsesInput(params.messages, model),
    max_output_tokens: maxTokens,
    store: false,
  }
  if (params.system) body.instructions = params.system
  if (params.temperature !== undefined) body.temperature = params.temperature
  // Reasoning depth: the caller resolves the model's native effort from the
  // catalog; without one, omit the param (the model default applies —
  // `thinking_budget` has no Responses equivalent, so an abstract budget
  // alone cannot shape the request).
  if (params.thinking?.effort) body.reasoning = { effort: params.thinking.effort }

  const tools = formatResponsesTools(params.tools ?? [], params.serverTools ?? [])
  if (tools.length > 0) {
    body.tools = tools
    // Both forms accepted live 2026-12-06, even alongside thinking.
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
 * `tool_result` blocks `function_call_output` items, in block order (the
 * vendor requires the output to "immediately follow its corresponding
 * function_call"). A tool call's replay items (see the module docs) go
 * immediately before it.
 *
 * @param messages - The conversation.
 * @param model - The model this request targets.
 * @returns The `input` array.
 */
export function formatResponsesInput(
  messages: ChatMessage[],
  model: string,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const m of messages) {
    // A `role: 'system'` message in `messages` takes the same paths as every
    // other role below, so its content is delivered in place — never dropped
    // or flattened to an empty message (the `system` parameter, when set,
    // still rides as `instructions`).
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
          out.push(...replayedItems(block.signature, model))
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
 * `output_text`; everything the user sends is an `input_*` part.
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
      // The same visible text placeholder the chat-completions path uses —
      // never a silent skip the model would answer with a hallucination.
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
 * Function tools set `strict: false` explicitly: callers' schemas use optional
 * properties and omit `additionalProperties: false` (accepted live 2026-12-06).
 * Server tools are forwarded as `{ type, ...config }`; the abstract `name`
 * field is dropped because Alibaba's built-in tools are identified by `type`
 * (`{type:'web_search'}` is the documented form — the `name`-bearing marker is
 * what chat-completions rejects with 400).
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
 * Parse a non-streaming `{baseUrl}/v1/responses` result.
 *
 * @param data - The parsed JSON response body.
 * @param model - The model this request targeted.
 * @param reportSearch - Whether the request carried a server tool (a search
 *   count is only metered then).
 * @yields {ChatEvent} Thinking, text, tool-use, and done events.
 */
export function* parseResponsesNonStreaming(
  data: Record<string, unknown>,
  model: string,
  reportSearch: boolean,
): Iterable<ChatEvent> {
  const output = (data.output as Array<Record<string, unknown>> | undefined) ?? []
  const replay = new ReplayItems(model)
  let webSearchCalls = 0
  for (const item of output) {
    if (item.type === 'web_search_call') webSearchCalls++
    replay.add(item)
    if (item.type === 'message') {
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
        ...replay.take(),
      }
    } else if (item.type === 'reasoning') {
      // The reasoning summary text is what the vendor sends back — surface it
      // as thinking events, the convention of this bond's chat-completions
      // path (`reasoning_content`).
      for (const part of (item.summary as Array<Record<string, unknown>> | undefined) ?? []) {
        if (part.type === 'summary_text' && typeof part.text === 'string' && part.text.length > 0) {
          yield { type: 'thinking', content: part.text }
        }
      }
    }
  }
  yield {
    type: 'done',
    usage: responsesUsage(
      data.usage as ResponsesUsage | undefined,
      data.tool_usage as ResponsesToolUsage | undefined,
      webSearchCalls,
      reportSearch,
    ),
  }
}

/**
 * Parse a streaming SSE response from `{baseUrl}/v1/responses`.
 *
 * @param response - The fetch Response whose body is an SSE stream.
 * @param model - The model the request targeted.
 * @param meta - The call's response metadata, recorded as the stream names the
 *   reply (and whose request id a host-echoed `request_id` is checked against).
 * @param endUserId - The request's abuse-attribution id, checked against a
 *   host-echoed user identity (see the identity check below).
 * @param reportSearch - Whether the request carried a server tool (a search
 *   count is only metered then).
 * @yields {ChatEvent} Thinking, text, tool-call progress, tool-use, keep-alive,
 *   and done events.
 */
export async function* parseResponsesStream(
  response: Response,
  model: string,
  meta?: ProviderResponseMeta,
  endUserId?: string,
  reportSearch = false,
): AsyncIterable<ChatEvent> {
  const reader = response.body?.getReader()
  if (!reader) {
    yield {
      type: 'error',
      message: 'No response body from Alibaba.',
      errorKey: 'ai.error.noResponseBody',
    }
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let usage: TokenUsage | null = null
  /** Function calls in progress, keyed by output item id. */
  const calls = new Map<string, { callId: string; name: string }>()
  const replay = new ReplayItems(model)
  /**
   * `web_search_call` items started — the vendor bills each one. Counted when
   * the call starts so a stream cut mid-search still meters it; the vendor's
   * own count (see `responsesUsage`) takes precedence on the final `done`.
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
      logger.debug('Skipping malformed Alibaba Responses SSE JSON line', { json, error })
      return
    }
    // The reply's own identity: the stream carries it on the container
    // response object (`response.created` / `response.completed` / …).
    const envelope = event.response as { id?: unknown; model?: unknown; user?: unknown } | undefined
    if (meta) {
      if (typeof envelope?.id === 'string') meta.responseId = envelope.id
      if (typeof envelope?.model === 'string') meta.model = envelope.model
    }
    // The request's identity verified against whatever the host echoes back —
    // a reply carrying somebody else's identity is not ours to stream on
    // (2026-10-16 a conversation was handed a complete foreign completion and
    // nothing could tell). Alibaba echoes neither `user` nor `request_id`
    // today (verified live 2026-12-06), so this only fires on hosts that do.
    const echoedUser = typeof envelope?.user === 'string' ? envelope.user : undefined
    const echoedRequest =
      typeof event.request_id === 'string'
        ? event.request_id
        : typeof event.requestId === 'string'
          ? event.requestId
          : undefined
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
      case 'response.output_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield { type: 'text', content: event.delta }
        }
        return
      // Alibaba streams the model's reasoning text — the same content the
      // chat-completions path reports as `reasoning_content` → thinking.
      case 'response.reasoning_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield { type: 'thinking', content: event.delta }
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
        if (call && typeof event.delta === 'string' && event.delta.length > 0) {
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
            ...replay.take(),
          }
        } else if (item) {
          replay.add(item)
        }
        return
      case 'response.completed':
      case 'response.incomplete': {
        const res = event.response as {
          usage?: ResponsesUsage
          tool_usage?: ResponsesToolUsage
          incomplete_details?: unknown
        }
        usage = responsesUsage(res?.usage, res?.tool_usage, webSearchCalls, reportSearch)
        if (event.type === 'response.incomplete') {
          logger.warn('Alibaba response incomplete', { details: res?.incomplete_details })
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
        logger.error('Alibaba Responses streaming error event', {
          type: err.type,
          code: err.code,
          message: err.message,
        })
        yield streamErrorEvent(`${err.code ?? err.type ?? ''} ${err.message ?? ''}`)
        return
      }
      default:
      // Lifecycle, reasoning-done, and server-tool progress events carry
      // nothing to forward; the caller yields keep_alive for them.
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
        // Alibaba's Responses SSE writes `data:<json>` with NO space (and
        // `id:`/`event:`/`:comment` lines this skips) — unlike its
        // chat-completions stream, which uses `data: `.
        if (!line.startsWith('data:')) continue
        for (const event of handle(line.slice(5).trim())) {
          yielded = true
          yield event
          // A truncated turn must not fall through to a successful `done`.
          if (event.type === 'error') return
        }
      }
      if (!yielded) yield { type: 'keep_alive' }
    }
    if (buffer.startsWith('data:')) {
      for (const event of handle(buffer.slice(5).trim())) {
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
    logger.error('Alibaba Responses stream ended without a terminal event')
    yield {
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    }
    return
  }
  yield { type: 'done', usage, ...(meta ? { provider: meta } : {}) }
}
