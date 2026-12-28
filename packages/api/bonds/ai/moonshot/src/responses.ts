/**
 * Moonshot (Kimi) Responses API (`/v1/responses`) wire format: request
 * building and response parsing for {@link MoonshotAIProvider}.
 *
 * Why this transport exists alongside `/v1/chat/completions`: Moonshot's
 * server-side web search is served on the Responses API — `POST
 * {baseUrl}/v1/responses` with `tools: [{type: 'web_search'}]` — while the
 * chat-completions `$web_search` built-in is deprecated and "not recommended"
 * by the vendor. Documented at https://platform.kimi.ai/docs/api/responses
 * (international; the CN platform documents the same shape on
 * https://platform.kimi.com/docs/api/responses, host `api.moonshot.cn`).
 * The endpoint serves `kimi-k3.2-flash` (added to its request schema by
 * 2026-12-28, when a real search beside a function tool also ran live on it),
 * `kimi-k3.1-pro`, `kimi-k3.1-pro-highspeed` and `kimi-k3`. Requests without
 * server tools keep taking the existing chat-completions transport unchanged.
 *
 * Wire facts verified LIVE on `api.moonshot.ai` / `kimi-k3.1-pro`,
 * 2026-12-06 (probes in `.agent-scratch-security-audit/moonshot-*`):
 *
 * - Streaming search + function call + text all work in one stream
 *   (`web_search_call` item events, `function_call_arguments.delta`,
 *   `output_text.delta`, terminal `response.completed`).
 * - `input` message items carry their text as `input_text` / `output_text`
 *   PARTS, never a bare `content` string: re-probed 2026-12-28 on
 *   kimi-k3.2-flash and kimi-k3.1-pro, a bare-string item came back with no
 *   search on 8 of 8 sends (the model saying it has no web search access)
 *   while the parts form searched on 8 of 8. The 2026-12-06 recording was
 *   made with the bare-string form, which still searched then. See
 *   `formatResponsesInput`.
 * - A searched turn is not a reliable answer (re-measured 2026-12-28): with a
 *   function tool beside the search tool, 10 of 18 turns on kimi-k3.1-pro and
 *   6 of 18 on kimi-k3.2-flash at reasoning_effort `high` came back
 *   `completed` holding only a `web_search_call` and a `reasoning` item, with
 *   no message. That is the vendor's reply (status `completed`, no error), so
 *   it is streamed as a `done` with no text. The catalog therefore carries no
 *   `webSearchToolType` for any Kimi model until that changes; a caller that
 *   passes `serverTools` itself still gets this transport.
 * - The terminal `usage` object carries NO search count —
 *   `{input_tokens, input_tokens_details:{cached_tokens, cache_write_tokens},
 *   output_tokens, output_tokens_details:{reasoning_tokens}, total_tokens}`.
 *   The vendor bills each executed search per `web_search_call` item
 *   ("Each executed search is billed per call ($0.005 per call …)"; the CN
 *   platform quotes ￥0.03/次), so the count is taken from those items.
 * - A stateless two-turn tool conversation MUST replay the prior turn's
 *   `reasoning` item: replaying the full prior output plus the
 *   `function_call_output` produced the final answer with no repeated call,
 *   while replaying the `function_call` alone made the model re-issue the
 *   same tool call (same loop the OpenAI Responses transport documents).
 *   There is no encrypted reasoning on this vendor (the `reasoning` output
 *   item carries only a `summary`; `encrypted_content` is always null and
 *   the `include` enum is web-search-only), so the summary-bearing item
 *   itself is what gets replayed. The docs say a replayed `web_search_call`
 *   item is "kept for history only and ignored during conversion"; it is
 *   replayed alongside the reasoning so the model can see it already
 *   searched.
 * - Accepted verbatim: `store: false` (the response reports `store: false`
 *   always), `instructions`, `reasoning.effort` (`low|high|max`; the five
 *   levels `low|medium|high|xhigh|max` on `kimi-k3.2-flash`, each served live
 *   2026-12-28 — see effort.ts), `max_output_tokens`, `safety_identifier`,
 *   `strict: false` on function tools. REJECTED with 400 `invalid_request_error`: `tool_choice:
 *   'required'` ("unsupported tool_choice value") and a named
 *   `tool_choice` ("incompatible with thinking enabled" — K3 thinking is
 *   forced on), so NO `tool_choice` is ever sent on this transport; only
 *   the default `'auto'` is served.
 * - The response echoes its own `id` (`resp_…`) and `model`, and `store`;
 *   it does NOT echo `user` / `safety_identifier` / any request id, so the
 *   identity check below (like the one on the chat-completions path) fires
 *   only when a host actually echoes one.
 * - HTTP errors are `{error: {type, code, message}}`; the stream can also
 *   carry `error` / `response.failed` events (documented event types).
 *
 * Requests are stateless (`store: false`): the full conversation is sent
 * each time, as with chat/completions. A prior tool call is replayed as a
 * `function_call` item rebuilt from its `tool_use` block, preceded by the
 * reasoning and `web_search_call` items the model produced before it.
 * Those travel in the tool call's `signature` (the provider-opaque replay
 * token callers persist with each `tool_use`). Reasoning is only replayed
 * to the model that produced it.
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

import { acceptsEffort } from './effort.js'

const logger = getLogger()

/** Prefix marking a `tool_use.signature` that carries Responses API items to replay. */
const REPLAY_PREFIX = 'moonshot-responses-items:v1:'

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
 * a different model is dropped — there is no encrypted reasoning on this
 * vendor, and a summary produced by another model is noise to this one —
 * while its web search items are kept (the docs convert them to history).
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
    logger.warn('Dropping an unreadable Moonshot replay signature', { error })
    return []
  }
}

/** Usage object as reported on a Responses API `response` (verified live 2026-12-06). */
interface ResponsesUsage {
  input_tokens?: number
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number | null } | null
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }
  total_tokens?: number
}

/**
 * Build the request body for `POST /v1/responses`.
 *
 * Deliberate differences from the OpenAI Responses body (each verified live
 * 2026-12-06, see the module docs): NO `include` (the enum is web-search-only
 * and this vendor has no encrypted reasoning to request), NO `tool_choice`
 * (both forced forms 400; only the default `'auto'` is served), and
 * `safety_identifier` carries the caller's abuse-attribution id. Temperature
 * is never sent — kimi-k3 models fix it upstream.
 *
 * @param params - The caller's chat parameters.
 * @param model - The resolved model id.
 * @param maxTokens - The resolved output-token limit.
 * @param useStream - Whether to request an SSE stream.
 * @param canonicalModel - The CATALOG id the effort levels are read for (`model`
 *   itself when omitted; it differs only under a `modelMap`).
 * @returns The JSON request body.
 */
export function buildResponsesBody(
  params: ChatParams,
  model: string,
  maxTokens: number,
  useStream: boolean,
  canonicalModel = model,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    // Provider-native tunables first (e.g. `prompt_cache_key`,
    // `prompt_cache_options`, `text.format`), so the structural fields below
    // always win and cannot be broken.
    ...(params.extraBody ?? {}),
    // Abuse attribution (see ChatParams.endUserId): the Responses API's
    // documented field for it. The vendor accepts it but does not echo it.
    ...(params.endUserId ? { safety_identifier: params.endUserId } : {}),
    model,
    input: formatResponsesInput(params.messages, model),
    max_output_tokens: maxTokens,
    store: false,
  }
  if (params.system) body.instructions = params.system
  // Only a level the model documents rides here (see effort.ts): the endpoint
  // ignores an undocumented one and would run the turn at its default, `max`.
  const effort = params.thinking?.effort
  if (acceptsEffort(canonicalModel, effort)) {
    body.reasoning = { effort }
  }
  const tools = formatResponsesTools(params.tools ?? [], params.serverTools ?? [])
  if (tools.length > 0) {
    // No `tool_choice`: this vendor rejects 'required' (400 "unsupported
    // tool_choice value") and named function choices (400 "incompatible with
    // thinking enabled") — only the default 'auto' is served on /v1/responses.
    body.tools = tools
  }
  if (useStream) body.stream = true
  return body
}

/**
 * Convert `ChatMessage`s to Responses API input items. Text and images become
 * message items; `tool_use` blocks become `function_call` items and
 * `tool_result` blocks `function_call_output` items, in block order. A tool
 * call's replay items (see the module docs) go immediately before it.
 *
 * A message's text is ALWAYS sent as `input_text` / `output_text` content
 * parts, never as the item's bare `content` string. Both forms are accepted,
 * but only the parts form lets the server-side `web_search` tool run: probed
 * live 2026-12-28 on kimi-k3.2-flash and kimi-k3.1-pro, an item such as
 * `{ role: 'user', content: '…' }` came back with no search every time (0 of
 * 8 sends, the model answering that it has no web search access) while the
 * same words in a `[{ type: 'input_text', text }]` part searched every time
 * (8 of 8), with a system message, prior assistant text and a tool round-trip
 * in front of it. Until then the bare string was sent for a string-content
 * message, so no Synthase turn on a flagged Kimi model ever searched.
 *
 * Empty text is dropped rather than sent: the endpoint rejects a text part
 * with no text ("text content is empty") and a message with nothing in it
 * ("the message … must not be empty"), each with HTTP 400 (same probes).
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
      if (m.content.length > 0) {
        out.push({
          role: m.role,
          content: [formatResponsesPart({ type: 'text', text: m.content }, m.role)],
        })
      }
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
        case 'text':
          // No empty text part: the endpoint refuses one (see the doc comment).
          if (block.text.length > 0) parts.push(formatResponsesPart(block, m.role))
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
 * Document/audio/video blocks become the same visible text placeholder the
 * chat-completions path uses — the model must see that an attachment existed,
 * even though this provider cannot open it.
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
 * `additionalProperties: false`, which strict mode would reject. Server tools
 * are forwarded as `{ ...config }` with the abstract `name` field dropped —
 * Moonshot's built-ins are identified by `type` (e.g. `{type:'web_search'}`).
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
 * Normalize Responses API usage to `TokenUsage`. `input_tokens` is the TOTAL,
 * with `cached_tokens` and `cache_write_tokens` mutually-exclusive subsets
 * (verified live: the search's result pages land as cache-write tokens);
 * they are reported separately so consumers do not double-count them — the
 * same semantics as this package's chat-completions path.
 *
 * `webSearchRequests` comes from counting this response's `web_search_call`
 * items — the unit the vendor bills (usage itself carries no search count).
 *
 * @param usage - The `usage` object of a completed response.
 * @param webSearchCalls - How many `web_search_call` items the response carried.
 * @returns The normalized usage.
 */
export function responsesUsage(
  usage: ResponsesUsage | undefined | null,
  webSearchCalls = 0,
): TokenUsage {
  const cached = usage?.input_tokens_details?.cached_tokens ?? 0
  const written = usage?.input_tokens_details?.cache_write_tokens ?? 0
  const reasoning = usage?.output_tokens_details?.reasoning_tokens
  return {
    inputTokens: Math.max(0, (usage?.input_tokens ?? 0) - cached - written),
    outputTokens: usage?.output_tokens ?? 0,
    ...(typeof reasoning === 'number' ? { reasoningOutputTokens: reasoning } : {}),
    cacheReadInputTokens: cached,
    ...(written > 0 ? { cacheCreationInputTokens: written } : {}),
    ...(webSearchCalls > 0 ? { webSearchRequests: webSearchCalls } : {}),
  }
}

/**
 * Map a mid-stream error's code/type/message to the client-facing `error`
 * event — the same classification the chat-completions path applies.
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
 * Parse a non-streaming `/v1/responses` result.
 *
 * @param data - The parsed JSON response body.
 * @param model - The model this request targeted.
 * @param countSearches - Whether the request carried a server tool; the
 *   search metering is gated on it so a request that asked for no server
 *   tool can never be billed one.
 * @yields {ChatEvent} Text, tool-use, and done events.
 */
export function* parseResponsesNonStreaming(
  data: Record<string, unknown>,
  model: string,
  countSearches = false,
): Iterable<ChatEvent> {
  const output = (data.output as Array<Record<string, unknown>> | undefined) ?? []
  const replay = new ReplayItems(model)
  let webSearchCalls = 0
  for (const item of output) {
    if (item.type === 'web_search_call' && countSearches) webSearchCalls++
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
    }
  }
  yield {
    type: 'done',
    usage: responsesUsage(data.usage as ResponsesUsage | undefined, webSearchCalls),
  }
}

/** Options for {@link parseResponsesStream}. */
export interface ParseResponsesStreamOptions {
  /** The call's response metadata, recorded as the stream names the reply. */
  meta?: ProviderResponseMeta
  /** The request's abuse-attribution id, checked against a host-echoed user. */
  endUserId?: string
  /** Whether the request carried a server tool (gates the search metering). */
  countSearches?: boolean
}

/**
 * Parse a streaming SSE response from `/v1/responses`.
 *
 * @param response - The fetch Response whose body is an SSE stream.
 * @param model - The model the request targeted.
 * @param options - Meta / identity / metering options.
 * @yields {ChatEvent} Thinking (the vendor's reasoning summaries), tool-call
 *   progress, text, keep-alive, usage-snapshot, and done/error events.
 */
export async function* parseResponsesStream(
  response: Response,
  model: string,
  options: ParseResponsesStreamOptions = {},
): AsyncIterable<ChatEvent> {
  const { meta, endUserId, countSearches = false } = options
  const reader = response.body?.getReader()
  if (!reader) {
    yield {
      type: 'error',
      message: 'No response body from Moonshot.',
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
   * `web_search_call` items started — each one is billed. Counted when the
   * call starts so a stream cut mid-search still meters it.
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
      logger.debug('Skipping malformed Moonshot Responses SSE JSON line', { json, error })
      return
    }
    // The reply's own identity: the Responses stream carries it on the
    // container event (`response.created` / `response.completed`).
    const envelope = event.response as
      { id?: unknown; model?: unknown; user?: unknown; safety_identifier?: unknown } | undefined
    if (meta) {
      if (typeof envelope?.id === 'string') meta.responseId = envelope.id
      if (typeof envelope?.model === 'string') meta.model = envelope.model
    }
    // The request's identity verified against whatever the host echoes back —
    // a reply carrying somebody else's identity is not ours to stream on
    // (2026-10-16 a conversation was handed a complete foreign completion and
    // nothing could tell). This vendor echoes none of these fields today
    // (verified live 2026-12-06: `safety_identifier` comes back `null`, no
    // `user`, no request id), so the check is defensive here and fires only
    // when one of them IS present, exactly like the chat-completions path.
    const echoedUser =
      typeof envelope?.user === 'string'
        ? envelope.user
        : typeof envelope?.safety_identifier === 'string'
          ? envelope.safety_identifier
          : undefined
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
      case 'response.reasoning_summary_text.delta':
        // The vendor's reasoning surfaces ONLY as summary text on this API —
        // surfaced as `thinking` events, the convention of this package's
        // chat-completions path (`reasoning_content` deltas → thinking).
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield { type: 'thinking', content: event.delta }
        }
        return
      case 'response.output_item.added':
        if (item?.type === 'web_search_call') {
          if (countSearches) {
            webSearchCalls++
            // Metering snapshot: the search is billed even if the turn is
            // cut. The consumer books the LATEST snapshot, so carry forward
            // the real token counts this stream has already reported (on
            // this vendor usage only arrives with the terminal event, so
            // before that the only counts that exist are zeros) instead of
            // overwriting them.
            yield {
              type: 'usage',
              usage: usage
                ? { ...usage, webSearchRequests: webSearchCalls }
                : { inputTokens: 0, outputTokens: 0, webSearchRequests: webSearchCalls },
            }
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
            ...replay.take(),
          }
        } else if (item) {
          replay.add(item)
        }
        return
      case 'response.completed':
      case 'response.incomplete': {
        const res = event.response as { usage?: ResponsesUsage; incomplete_details?: unknown }
        usage = responsesUsage(res?.usage, countSearches ? webSearchCalls : 0)
        if (event.type === 'response.incomplete') {
          logger.warn('Moonshot response incomplete', { details: res?.incomplete_details })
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
        logger.error('Moonshot Responses streaming error event', {
          type: err.type,
          code: err.code,
          message: err.message,
        })
        yield streamErrorEvent(`${err.code ?? err.type ?? ''} ${err.message ?? ''}`)
        return
      }
      default:
      // Lifecycle (`response.created`, `response.in_progress`,
      // `content_part.*`, `reasoning_summary_part.*`, `.done` events,
      // `web_search_call.in_progress|.searching|.completed`) carries nothing
      // to forward; the caller yields keep_alive for them.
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
    // exhausted — a mid-stream error event or a consumer that stops
    // iterating. A live-but-unread body holds its connection out of the pool
    // until GC reclaims it. Cancel is a no-op on an exhausted stream, and
    // best-effort overall: a body already destroyed by a caller abort or a
    // connection reset must not turn cleanup into a secondary failure.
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
    logger.error('Moonshot Responses stream ended without a terminal event')
    yield {
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    }
    return
  }
  yield { type: 'done', usage, ...(meta ? { provider: meta } : {}) }
}
