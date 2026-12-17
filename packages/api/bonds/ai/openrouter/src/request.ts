/**
 * Builds the body of `POST /chat/completions` from the core `ChatParams`.
 *
 * OpenRouter speaks the OpenAI chat-completions wire format and adds its own
 * fields on top: `models` (fallback routing), `provider` (provider-routing
 * preferences), a unified `reasoning` object and `usage` accounting. This
 * module maps the core's generic messages, tools and options onto that body.
 *
 * @module
 */

import type { AITool, ChatMessage, ChatParams, ContentBlock } from '@molecule/api-ai'

import type { OpenRouterProviderPreferences } from './types.js'
import { isRecord } from './utilities.js'

/**
 * The most stop sequences sent. OpenRouter forwards `stop` to the upstream
 * provider, and the strictest common one (OpenAI) rejects more than 4; the
 * rest of a longer list is left out.
 */
export const MAX_STOP_SEQUENCES = 4

/** Audio media types OpenRouter's `input_audio` part accepts, mapped to its `format` value. */
const AUDIO_FORMATS: Readonly<Record<string, string>> = {
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
}

/** The resolved values `buildChatBody` needs beyond the caller's `ChatParams`. */
export interface ChatBodyOptions {
  /** The model id to request. */
  model: string
  /** The output-token limit. */
  maxTokens: number
  /** The sampling temperature, when the request or the config sets one. */
  temperature?: number
  /** Whether to request an SSE stream. */
  stream: boolean
  /** Models OpenRouter tries after `model` fails. */
  fallbackModels?: string[]
  /** Provider-routing preferences for the body's `provider` object. */
  providerPreferences?: OpenRouterProviderPreferences
}

/**
 * Build the request body for `POST /chat/completions`.
 *
 * Layering, lowest to highest: the configured routing defaults (`models`,
 * `provider`), then the caller's `extraBody`, then the structural fields
 * (`model`, `messages`, `max_tokens`, `tools`, `stream`, `usage`), which always
 * win so `extraBody` can add tunables but never break the wire protocol.
 *
 * @param params - The caller's chat parameters.
 * @param options - The resolved model, limits and routing defaults.
 * @returns The JSON request body.
 */
export function buildChatBody(
  params: ChatParams,
  options: ChatBodyOptions,
): Record<string, unknown> {
  const { model } = options
  const fallbacks = (options.fallbackModels ?? []).filter((id) => id && id !== model)

  const body: Record<string, unknown> = {
    // Fallback routing: OpenRouter tries the `models` list in order. The
    // requested model leads it, so it is tried first however OpenRouter
    // weighs `model` against `models`.
    ...(fallbacks.length > 0 ? { models: [model, ...fallbacks] } : {}),
    ...(options.providerPreferences ? { provider: options.providerPreferences } : {}),
    // BYO / provider-native tunables (top_k, transforms, plugins, response_format, …).
    ...(params.extraBody ?? {}),
    // Abuse attribution (see ChatParams.endUserId): OpenRouter's `user` field.
    ...(params.endUserId ? { user: params.endUserId } : {}),
    model,
    messages: formatMessages(params.messages, params.system, params.cacheControl !== undefined),
    max_tokens: options.maxTokens,
    // OpenRouter's usage accounting: token counts and the billed `cost` on the
    // reply (the last SSE chunk when streaming).
    usage: { include: true },
    stream: options.stream,
  }
  if (options.temperature !== undefined) body.temperature = options.temperature

  const reasoning = reasoningParam(params)
  if (reasoning) body.reasoning = reasoning

  if (params.stop?.length) body.stop = params.stop.slice(0, MAX_STOP_SEQUENCES)

  if (params.tools?.length) {
    body.tools = formatTools(params.tools)
    if (params.toolChoice === 'required') {
      body.tool_choice = 'required'
    } else if (typeof params.toolChoice === 'object' && params.toolChoice.type === 'tool') {
      body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
    }
  }
  return body
}

/**
 * Map `ChatParams.thinking` onto OpenRouter's unified `reasoning` object.
 *
 * `thinking.effort` (the model's native effort value, resolved by the caller)
 * becomes `reasoning.effort`; otherwise a positive `budgetTokens` becomes
 * `reasoning.max_tokens`. OpenRouter accepts only one of the two, so the other
 * is dropped from any `extraBody.reasoning` it is merged into (that object's
 * other keys, such as `exclude`, are kept).
 *
 * @param params - The caller's chat parameters.
 * @returns The `reasoning` object, or `undefined` when thinking is not requested.
 */
function reasoningParam(params: ChatParams): Record<string, unknown> | undefined {
  const { thinking } = params
  if (!thinking) return undefined
  const extra = params.extraBody?.reasoning
  const { effort: _effort, max_tokens: _maxTokens, ...rest } = isRecord(extra) ? extra : {}
  if (thinking.effort) return { ...rest, effort: thinking.effort }
  if (thinking.budgetTokens > 0) return { ...rest, max_tokens: thinking.budgetTokens }
  return { ...rest, enabled: true }
}

/**
 * Convert the core `ChatMessage`s to OpenRouter's (OpenAI-format) messages.
 *
 * The system prompt becomes a leading `{ role: 'system' }` message — a text
 * part carrying a `cache_control` breakpoint when caching is requested, the
 * form OpenRouter documents for providers that need explicit breakpoints
 * (providers that cache on their own ignore it). `tool_use` blocks become an
 * assistant message's `tool_calls`, and each `tool_result` its own
 * `{ role: 'tool' }` message. An assistant message's `reasoning` is replayed in
 * OpenRouter's `reasoning` field so reasoning models keep their continuity
 * across a tool-call loop.
 *
 * @param messages - The conversation.
 * @param system - The system prompt, when there is one.
 * @param cacheSystem - Whether to mark the system prompt as a prompt-cache breakpoint.
 * @returns The `messages` array for the request body.
 */
export function formatMessages(
  messages: ChatMessage[],
  system: string | undefined,
  cacheSystem: boolean,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  if (system) {
    out.push({
      role: 'system',
      content: cacheSystem
        ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
        : system,
    })
  }

  for (const message of messages) {
    if (message.role === 'system') {
      out.push({ role: 'system', content: textOf(message.content) })
      continue
    }
    const reasoning =
      message.role === 'assistant' && message.reasoning ? { reasoning: message.reasoning } : {}
    if (typeof message.content === 'string') {
      out.push({ role: message.role, content: message.content, ...reasoning })
      continue
    }

    const parts: Array<Record<string, unknown>> = []
    const toolCalls: Array<Record<string, unknown>> = []
    const toolResults: Array<Record<string, unknown>> = []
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
            typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
        })
      } else {
        parts.push(formatContentPart(block))
      }
    }

    if (toolResults.length > 0) {
      out.push(...toolResults)
      // Non-tool parts of the same message (a screenshot riding a tool result)
      // follow the tool messages as their own message instead of being lost.
      if (parts.length > 0) out.push({ role: message.role, content: collapseParts(parts) })
    } else if (toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: parts.length > 0 ? collapseParts(parts) : null,
        tool_calls: toolCalls,
        ...reasoning,
      })
    } else {
      out.push({ role: message.role, content: collapseParts(parts), ...reasoning })
    }
  }
  return out
}

/**
 * Map one content block (text, image, document, audio, video) to OpenRouter's
 * content-part shape. PDFs are sent as `file` parts and WAV/MP3 audio as
 * `input_audio` parts; any other document, audio or video type becomes a text
 * placeholder naming the attachment.
 *
 * @param block - A content block other than `tool_use` / `tool_result`.
 * @returns The content part.
 */
export function formatContentPart(
  block: Exclude<ContentBlock, { type: 'tool_use' } | { type: 'tool_result' }>,
): Record<string, unknown> {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      return {
        type: 'image_url',
        image_url: { url: `data:${block.mediaType};base64,${block.data}` },
      }
    case 'document':
      if (block.mediaType === 'application/pdf') {
        return {
          type: 'file',
          file: {
            filename: block.filename ?? 'document.pdf',
            file_data: `data:application/pdf;base64,${block.data}`,
          },
        }
      }
      return placeholder('Document', block.mediaType)
    case 'audio': {
      const format = AUDIO_FORMATS[block.mediaType.toLowerCase()]
      return format
        ? { type: 'input_audio', input_audio: { data: block.data, format } }
        : placeholder('Audio', block.mediaType)
    }
    case 'video':
      return placeholder('Video', block.mediaType)
  }
}

/**
 * Convert the core `AITool` definitions to OpenRouter's `tools` array.
 *
 * @param tools - The tools the model may call.
 * @returns The `tools` array for the request body.
 */
export function formatTools(tools: AITool[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
}

/**
 * The text placeholder for an attachment OpenRouter cannot take.
 *
 * @param kind - What the attachment is (`Document`, `Audio`, `Video`).
 * @param mediaType - Its media type.
 * @returns A text content part naming the attachment.
 */
function placeholder(kind: string, mediaType: string): Record<string, unknown> {
  return {
    type: 'text',
    text: `[${kind} attachment (${mediaType}) — not supported by this provider]`,
  }
}

/**
 * Send a lone text part as a plain string, the most widely accepted form.
 *
 * @param parts - The content parts.
 * @returns The string, or the parts unchanged.
 */
function collapseParts(
  parts: Array<Record<string, unknown>>,
): string | Array<Record<string, unknown>> {
  const [first] = parts
  return parts.length === 1 && first.type === 'text' && typeof first.text === 'string'
    ? first.text
    : parts
}

/**
 * The text of a message's content: the string itself, or its text blocks joined.
 *
 * @param content - A message's content.
 * @returns The text.
 */
function textOf(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content
  return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}
