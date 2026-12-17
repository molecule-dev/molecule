/**
 * Builds the `POST /chat/completions` request body from `ChatParams`.
 *
 * Mistral's request schema is closed: a field it does not define is rejected
 * with HTTP 422, so only fields Mistral documents are ever written here.
 *
 * @module
 */

import { createHash, randomBytes } from 'node:crypto'

import type { AITool, ChatMessage, ChatParams, ContentBlock } from '@molecule/api-ai'

/** A JSON object on the wire. */
type WireObject = Record<string, unknown>

/** The content blocks that become message content (everything but tool calls and results). */
type ContentPart = Exclude<ContentBlock, { type: 'tool_use' } | { type: 'tool_result' }>

/** The only tool-call id shape Mistral accepts in a request. */
const MISTRAL_TOOL_CALL_ID = /^[a-zA-Z0-9]{9}$/

const ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** The highest sampling temperature Mistral accepts. */
const MAX_TEMPERATURE = 1.5

/**
 * Spell nine bytes as a nine-character id in Mistral's alphabet.
 *
 * @param bytes - At least nine bytes.
 * @returns The id.
 */
function idFrom(bytes: Uint8Array): string {
  let id = ''
  for (let i = 0; i < 9; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length]
  return id
}

/**
 * Make a tool-call id Mistral accepts. Mistral rejects a request whose
 * tool-call id is not exactly nine letters and digits, which is what every
 * id minted by another provider looks like to it (`call_…`, `toolu_…`) — a
 * conversation started on another model would fail on its first replayed
 * tool call. An id already in Mistral's shape is kept; any other id maps to
 * the same nine characters every time, so a call and its result still pair.
 *
 * @param id - The tool-call id from the conversation history.
 * @returns The id to send to Mistral.
 */
export function toMistralToolCallId(id: string): string {
  if (MISTRAL_TOOL_CALL_ID.test(id)) return id
  return idFrom(createHash('sha256').update(id).digest())
}

/**
 * Mint an id for a tool call Mistral returned without one, so the caller can
 * pair the call with its result.
 *
 * @returns A new id in Mistral's own shape.
 */
export function mintToolCallId(): string {
  return idFrom(randomBytes(9))
}

/**
 * Tell the model about an attachment Mistral's chat API has no content type for.
 *
 * @param kind - The kind of attachment.
 * @param mediaType - The attachment's media type.
 * @returns A text part naming what was left out.
 */
function unsupportedPart(kind: string, mediaType: string): WireObject {
  return {
    type: 'text',
    text: `[${kind} attachment (${mediaType}) — not supported by this provider]`,
  }
}

/**
 * Map one content block to Mistral's content-chunk shape.
 *
 * @param block - A text or attachment block.
 * @returns The content chunk.
 */
function formatPart(block: ContentPart): WireObject {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text }
    case 'image':
      return { type: 'image_url', image_url: `data:${block.mediaType};base64,${block.data}` }
    case 'document':
      // Mistral reads a PDF passed as a Base64 data URI; it has no chunk for other documents.
      if (block.mediaType !== 'application/pdf') {
        return unsupportedPart('Document', block.mediaType)
      }
      return {
        type: 'document_url',
        document_url: `data:application/pdf;base64,${block.data}`,
        ...(block.filename ? { document_name: block.filename } : {}),
      }
    case 'audio':
      return { type: 'input_audio', input_audio: block.data }
    case 'video':
      return unsupportedPart('Video', block.mediaType)
  }
}

/**
 * Join the text of a list of content chunks.
 *
 * @param parts - Content chunks.
 * @returns The concatenated text of the text chunks.
 */
function textOf(parts: WireObject[]): string {
  return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
}

/**
 * Build a Mistral `thinking` content chunk for replaying an assistant
 * message's reasoning trace back into multi-turn history.
 *
 * @param reasoning - The assistant message's reasoning text.
 * @returns A Mistral thinking content chunk.
 */
function thinkingChunk(reasoning: string): WireObject {
  return { type: 'thinking', thinking: [{ type: 'text', text: reasoning }] }
}

/**
 * Derive an opaque, stable `prompt_cache_key` for Mistral prefix caching from
 * the conversation prefix (model, opaque user id, system prompt, and opening
 * non-system message). Contains no secrets or raw prompt text.
 *
 * @param params - The caller's chat parameters.
 * @param model - The resolved model id.
 * @returns An opaque cache routing key.
 */
function promptCacheKeyFor(params: ChatParams, model: string): string {
  const first = params.messages.find((message) => message.role !== 'system')
  let opening = ''
  if (first) {
    if (typeof first.content === 'string') {
      opening = first.content
    } else {
      opening = first.content
        .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
        .join('\n')
    }
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([model, params.endUserId ?? '', params.system ?? '', opening]))
    .digest('hex')
    .slice(0, 32)
  return `mol-${digest}`
}

/**
 * Convert `ChatMessage` objects to Mistral's message list. The system prompt
 * becomes a leading `system` message; a `tool_use` block becomes an assistant
 * message carrying `tool_calls`; a `tool_result` block becomes its own `tool`
 * message; `assistant` `reasoning` is replayed as a leading `thinking` chunk.
 *
 * @param messages - The conversation.
 * @param system - The system prompt, when there is one.
 * @returns The `messages` array of the request body.
 */
export function formatMessages(messages: ChatMessage[], system: string | undefined): WireObject[] {
  const out: WireObject[] = []
  // The function each tool call named, so a tool result can name it too.
  const toolNames = new Map<string, string>()
  if (system) out.push({ role: 'system', content: system })

  for (const message of messages) {
    const reasoning =
      message.role === 'assistant' && typeof message.reasoning === 'string' && message.reasoning
        ? message.reasoning
        : undefined
    if (typeof message.content === 'string') {
      if (reasoning) {
        const chunks: WireObject[] = [thinkingChunk(reasoning)]
        if (message.content) chunks.push({ type: 'text', text: message.content })
        out.push({ role: 'assistant', content: chunks })
      } else {
        out.push({ role: message.role, content: message.content })
      }
      continue
    }

    const parts: WireObject[] = []
    const toolCalls: WireObject[] = []
    const toolResults: WireObject[] = []
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        toolNames.set(block.id, block.name)
        toolCalls.push({
          id: toMistralToolCallId(block.id),
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        })
      } else if (block.type === 'tool_result') {
        const name = toolNames.get(block.tool_use_id)
        toolResults.push({
          role: 'tool',
          tool_call_id: toMistralToolCallId(block.tool_use_id),
          ...(name ? { name } : {}),
          content:
            typeof block.content === 'string'
              ? block.content
              : (JSON.stringify(block.content) ?? ''),
        })
      } else {
        parts.push(formatPart(block))
      }
    }

    if (message.role === 'system') {
      out.push({ role: 'system', content: textOf(parts) })
    } else if (toolResults.length > 0) {
      // Anything else in the same message (a screenshot riding a tool result)
      // goes inside the last tool message: Mistral accepts content chunks there,
      // and a user message placed straight after a tool message can be refused.
      if (parts.length > 0) {
        const last = toolResults[toolResults.length - 1]
        last.content = [{ type: 'text', text: last.content }, ...parts]
      }
      out.push(...toolResults)
    } else if (toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: reasoning ? [thinkingChunk(reasoning), ...parts] : textOf(parts) || null,
        tool_calls: toolCalls,
      })
    } else if (reasoning) {
      out.push({ role: 'assistant', content: [thinkingChunk(reasoning), ...parts] })
    } else if (parts.length === 1 && parts[0].type === 'text') {
      out.push({ role: message.role, content: parts[0].text })
    } else {
      out.push({ role: message.role, content: parts.length > 0 ? parts : '' })
    }
  }
  return out
}

/**
 * Convert `AITool` definitions to Mistral's `tools` array.
 *
 * @param tools - The tools the model may call.
 * @returns The `tools` array of the request body.
 */
function formatTools(tools: AITool[]): WireObject[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
}

/**
 * Build the request body for `POST /chat/completions`.
 *
 * @param params - The caller's chat parameters.
 * @param model - The resolved model id.
 * @param maxTokens - The resolved output-token limit.
 * @param useStream - Whether to request an SSE stream.
 * @returns The JSON request body.
 */
export function buildChatBody(
  params: ChatParams,
  model: string,
  maxTokens: number,
  useStream: boolean,
): WireObject {
  const body: WireObject = {
    // Provider-native tunables (`response_format`, `top_p`, `random_seed`, …).
    // Spread FIRST so the structural fields below always win and cannot be broken.
    ...(params.extraBody ?? {}),
    model,
    messages: formatMessages(params.messages, params.system),
    max_tokens: maxTokens,
    stream: useStream,
  }
  if (params.temperature !== undefined) {
    // Mistral rejects a temperature outside 0–1.5, a range narrower than the
    // 0–2 other providers accept; clamp rather than fail the request.
    body.temperature = Math.min(MAX_TEMPERATURE, Math.max(0, params.temperature))
  }
  // The caller resolves the model's native effort value from the model catalog.
  if (params.thinking?.effort) body.reasoning_effort = params.thinking.effort
  // Mistral uses an opaque `prompt_cache_key` to route shared prefixes to the same cache replica.
  if (params.cacheControl && body.prompt_cache_key === undefined) {
    body.prompt_cache_key = promptCacheKeyFor(params, model)
  }
  // Mistral's priority capacity is its fast tier. Standard is what an omitted field selects.
  if (params.speed === 'fast') body.service_tier = 'priority'

  const stop = params.stop?.filter((sequence) => sequence.length > 0) ?? []
  if (stop.length > 0) body.stop = stop

  if (params.tools?.length) {
    body.tools = formatTools(params.tools)
    if (params.toolChoice === 'required') {
      body.tool_choice = 'any'
    } else if (params.toolChoice === 'auto') {
      body.tool_choice = 'auto'
    } else if (params.toolChoice) {
      body.tool_choice = { type: 'function', function: { name: params.toolChoice.name } }
    }
  }
  return body
}
