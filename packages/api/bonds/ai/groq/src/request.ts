/**
 * Builds the `POST /chat/completions` request body from the core `ChatParams`.
 *
 * @module
 */

import type { AITool, ChatMessage, ChatParams, ContentBlock } from '@molecule/api-ai'

import { isRecord } from './utilities.js'

/** Groq accepts up to this many stop sequences. */
const MAX_STOP_SEQUENCES = 4

/** One JSON object on the wire. */
type WireObject = Record<string, unknown>

/** The per-request values the provider resolved before building the body. */
export interface ChatBodyOptions {
  /** The model id to call. */
  model: string
  /** The output-token limit (`max_completion_tokens`). */
  maxTokens: number
  /** The sampling temperature, when one applies. */
  temperature: number | undefined
  /** Whether to request an SSE stream. */
  stream: boolean
}

/**
 * Whether to request an SSE stream. Streaming is the default, as everywhere in
 * `@molecule/api-ai`, with one exception: Groq does not stream Structured
 * Outputs, so a `json_schema` response format is sent without streaming unless
 * the caller explicitly asked for a stream.
 *
 * @param params - The caller's chat parameters.
 * @returns `true` to send `stream: true`.
 */
export function shouldStream(params: ChatParams): boolean {
  if (params.stream !== undefined) return params.stream
  const format = params.extraBody?.response_format
  return !(isRecord(format) && format.type === 'json_schema')
}

/**
 * The text a block contributes where Groq takes text only: an assistant or
 * system message. Attachments become a short placeholder so the turn still
 * says one was there.
 *
 * @param block - A content block that is not a tool call or tool result.
 * @returns The block's text.
 */
function blockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'image':
      return `[Image attachment (${block.mediaType})]`
    case 'document':
      return `[Document attachment (${block.mediaType}) — not supported by this provider]`
    case 'audio':
      return `[Audio attachment (${block.mediaType}) — not supported by this provider]`
    case 'video':
      return `[Video attachment (${block.mediaType}) — not supported by this provider]`
    default:
      return ''
  }
}

/**
 * Map a content block of a user message to Groq's content-part shape. Images
 * are sent as base64 data URLs (vision models only); every other attachment
 * becomes a text placeholder.
 *
 * @param block - A content block that is not a tool call or tool result.
 * @returns The content part.
 */
function formatUserBlock(block: ContentBlock): WireObject {
  if (block.type === 'image') {
    return {
      type: 'image_url',
      image_url: { url: `data:${block.mediaType};base64,${block.data}` },
    }
  }
  return { type: 'text', text: blockText(block) }
}

/**
 * The `content` of a user message: a plain string for a single text part,
 * otherwise the parts themselves.
 *
 * @param blocks - The message's blocks, tool calls and results removed.
 * @returns The wire content.
 */
function userContent(blocks: ContentBlock[]): string | WireObject[] {
  const [first] = blocks
  if (blocks.length === 0) return ''
  if (blocks.length === 1 && first.type === 'text') return first.text
  return blocks.map(formatUserBlock)
}

/**
 * The reasoning to replay on an assistant message, when the caller kept it.
 *
 * @param message - The message being formatted.
 * @returns The `reasoning` field, or nothing.
 */
function replayedReasoning(message: ChatMessage): WireObject {
  return message.role === 'assistant' && message.reasoning ? { reasoning: message.reasoning } : {}
}

/**
 * Convert `ChatMessage`s to Groq's message format. The system prompt becomes a
 * leading `{ role: 'system' }` message.
 *
 * `tool_use` and `tool_result` blocks are serialized structurally: a
 * `tool_use` becomes an assistant message carrying `tool_calls`, a
 * `tool_result` its own `{ role: 'tool', tool_call_id, content }` message.
 * Assistant content is always a string: Groq accepts text only there.
 *
 * @param messages - The conversation.
 * @param systemPrompt - The system prompt, when there is one.
 * @returns The `messages` array.
 */
function formatMessages(messages: ChatMessage[], systemPrompt: string | undefined): WireObject[] {
  const out: WireObject[] = []
  if (systemPrompt) out.push({ role: 'system', content: systemPrompt })

  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push({ role: message.role, content: message.content, ...replayedReasoning(message) })
      continue
    }

    const blocks: ContentBlock[] = []
    const toolCalls: WireObject[] = []
    const toolResults: WireObject[] = []
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        })
      } else if (block.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content:
            typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''),
        })
      } else {
        blocks.push(block)
      }
    }
    const text = blocks.map(blockText).join('\n\n')

    if (toolResults.length > 0) {
      out.push(...toolResults)
      // Other parts of the SAME message (an image riding a tool result, as a
      // screenshot tool sends) follow as a user message instead of being dropped.
      if (blocks.length > 0) out.push({ role: 'user', content: userContent(blocks) })
    } else if (toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolCalls,
        ...replayedReasoning(message),
      })
    } else if (message.role === 'user') {
      out.push({ role: 'user', content: userContent(blocks) })
    } else {
      out.push({ role: message.role, content: text, ...replayedReasoning(message) })
    }
  }
  return out
}

/**
 * Convert `AITool` definitions to Groq's `tools` array.
 *
 * @param tools - The caller's tools.
 * @returns The function tools.
 */
function formatTools(tools: AITool[]): WireObject[] {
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
 * Build the request body for `POST /chat/completions`.
 *
 * `extraBody` is spread FIRST, so the structural fields set after it (`model`,
 * `messages`, `max_completion_tokens`, `stream`, `tools`) always win and a
 * provider-native tunable can never break the wire protocol.
 *
 * @param params - The caller's chat parameters.
 * @param options - The model, token limit, temperature and stream mode the provider resolved.
 * @returns The JSON request body.
 */
export function buildChatBody(params: ChatParams, options: ChatBodyOptions): WireObject {
  const body: WireObject = {
    ...(params.extraBody ?? {}),
    // Abuse attribution (see ChatParams.endUserId): Groq's `user` field.
    ...(params.endUserId ? { user: params.endUserId } : {}),
    model: options.model,
    messages: formatMessages(params.messages, params.system),
    // `max_tokens` is deprecated on Groq in favor of this name.
    max_completion_tokens: options.maxTokens,
    stream: options.stream,
  }
  if (options.temperature !== undefined) body.temperature = options.temperature

  // The caller resolves the model's own `reasoning_effort` value from its
  // catalog. Without one the parameter is omitted and the model default applies.
  if (params.thinking?.effort) body.reasoning_effort = params.thinking.effort

  if (params.stop?.length) body.stop = params.stop.slice(0, MAX_STOP_SEQUENCES)

  if (params.tools?.length) {
    body.tools = formatTools(params.tools)
    if (params.toolChoice === 'required') {
      body.tool_choice = 'required'
    } else if (typeof params.toolChoice === 'object') {
      body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
    }
  }

  if (options.stream) {
    // Adds a final chunk carrying the request's token usage.
    body.stream_options = { include_usage: true }
  } else {
    // Groq accepts stream options only together with `stream: true`.
    delete body.stream_options
  }
  return body
}
