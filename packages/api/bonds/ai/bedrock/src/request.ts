/**
 * Builds the Converse / ConverseStream request body from `@molecule/api-ai`
 * chat parameters.
 *
 * @module
 */

import type { ChatMessage, ChatParams, ContentBlock } from '@molecule/api-ai'

import { BEDROCK_MAX_STOP_SEQUENCES } from './constants.js'
import type {
  BedrockContentBlock,
  BedrockConverseRequest,
  BedrockInferenceConfig,
  BedrockMessage,
  BedrockSystemBlock,
  BedrockTool,
  BedrockToolConfig,
} from './types.js'
import { isRecord } from './utilities.js'

/**
 * Prefix on the `signature` this bond attaches to `tool_use` events. It marks
 * the token as a Bedrock reasoning signature, so one that another provider
 * minted (a Gemini thought signature in a conversation that switched
 * providers) is never sent to Bedrock as if it were one.
 */
export const BEDROCK_REASONING_SIGNATURE_PREFIX = 'bedrock-reasoning:'

/**
 * The user turn put before a conversation that opens with the assistant
 * (Converse requires the first message to be the user's).
 */
export const CONVERSATION_OPENER = '(Conversation start)'

/** Values Bedrock accepts in `requestMetadata` (its documented character set and length). */
const REQUEST_METADATA_VALUE = /^[a-zA-Z0-9\s:_@$#=/+,.-]{1,256}$/

/** The resolved values a request body is built with. */
export interface ConverseRequestOptions {
  /** Output-token limit. */
  maxTokens: number
  /** Sampling temperature, when one is set. */
  temperature?: number
  /** The per-call correlation id, recorded as `requestMetadata.molRequestId`. */
  requestId: string
}

/** Converse image formats by media type. */
const IMAGE_FORMATS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

/** Converse document formats by media type. */
const DOCUMENT_FORMATS: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/html': 'html',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
}

/** Converse audio formats by media type. */
const AUDIO_FORMATS: Record<string, string> = {
  'audio/aac': 'aac',
  'audio/x-aac': 'x-aac',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/x-matroska': 'mka',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
}

/** Converse video formats by media type. */
const VIDEO_FORMATS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/x-flv': 'flv',
  'video/mpeg': 'mpeg',
  'video/x-ms-wmv': 'wmv',
  'video/3gpp': 'three_gp',
}

/**
 * Look up a media type's Converse format, ignoring case and parameters
 * (`image/PNG; charset=…` → `png`).
 *
 * @param mediaType - The block's media type.
 * @param formats - The format table for the block kind.
 * @returns The Converse format, or `undefined` when Converse does not take it.
 */
function formatOf(mediaType: string, formats: Record<string, string>): string | undefined {
  const bare = mediaType.split(';')[0].trim().toLowerCase()
  return Object.hasOwn(formats, bare) ? formats[bare] : undefined
}

/**
 * Make a document name Bedrock accepts and that no other document in the
 * request uses: only letters, digits, single spaces, hyphens, parentheses and
 * square brackets, the extension dropped.
 *
 * @param filename - The attachment's file name, when it has one.
 * @param used - Names already given out in this request; the result is added.
 * @returns The document name.
 */
function documentName(filename: string | undefined, used: Set<string>): string {
  const stem = (filename ?? '').replace(/\.[A-Za-z0-9]{1,8}$/, '')
  const base =
    stem
      .replace(/[^A-Za-z0-9\s\-()[\]]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180) || 'document'
  let name = base
  for (let n = 2; used.has(name); n++) name = `${base} (${n})`
  used.add(name)
  return name
}

/**
 * A text stand-in for an attachment Converse cannot carry, so the model knows
 * one was there.
 *
 * @param kind - What the attachment was.
 * @param mediaType - Its media type.
 * @returns The text block.
 */
function placeholder(kind: string, mediaType: string): BedrockContentBlock {
  return { text: `[${kind} attachment (${mediaType}) — not supported by this provider]` }
}

/**
 * Map one generic content block to its Converse shape.
 *
 * @param block - The block.
 * @param documentNames - Document names already used in this request.
 * @returns The Converse block, or `undefined` for a block with nothing to send (blank text — Converse rejects it).
 */
function toConverseBlock(
  block: ContentBlock,
  documentNames: Set<string>,
): BedrockContentBlock | undefined {
  switch (block.type) {
    case 'text':
      return block.text.trim() ? { text: block.text } : undefined
    case 'image': {
      const format = formatOf(block.mediaType, IMAGE_FORMATS)
      return format
        ? { image: { format, source: { bytes: block.data } } }
        : placeholder('Image', block.mediaType)
    }
    case 'document': {
      const format = formatOf(block.mediaType, DOCUMENT_FORMATS)
      return format
        ? {
            document: {
              format,
              name: documentName(block.filename, documentNames),
              source: { bytes: block.data },
            },
          }
        : placeholder('Document', block.mediaType)
    }
    case 'audio': {
      const format = formatOf(block.mediaType, AUDIO_FORMATS)
      return format
        ? { audio: { format, source: { bytes: block.data } } }
        : placeholder('Audio', block.mediaType)
    }
    case 'video': {
      const format = formatOf(block.mediaType, VIDEO_FORMATS)
      return format
        ? { video: { format, source: { bytes: block.data } } }
        : placeholder('Video', block.mediaType)
    }
    case 'tool_use':
      return {
        toolUse: {
          toolUseId: block.id,
          name: block.name,
          // Converse takes a tool input as a JSON object only.
          input: isRecord(block.input) ? block.input : {},
        },
      }
    case 'tool_result': {
      const text =
        typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? null)
      return {
        toolResult: {
          toolUseId: block.tool_use_id,
          // Converse rejects a blank text block, and an empty result is still an answer.
          content: [{ text: text.trim() ? text : '(empty result)' }],
        },
      }
    }
  }
}

/**
 * Whether a block must lead its message: reasoning before the assistant's
 * reply, and tool results before anything else in the user turn that answers
 * a tool call.
 *
 * @param block - The block.
 * @returns `true` for a reasoning or tool-result block.
 */
function leadsMessage(block: BedrockContentBlock): boolean {
  return 'reasoningContent' in block || 'toolResult' in block
}

/**
 * Put leading blocks first, keeping the order within each group.
 *
 * @param blocks - A message's blocks.
 * @returns The ordered blocks.
 */
function orderBlocks(blocks: BedrockContentBlock[]): BedrockContentBlock[] {
  return [...blocks.filter(leadsMessage), ...blocks.filter((block) => !leadsMessage(block))]
}

/**
 * The text of a message, for a system message folded into `system`.
 *
 * @param content - The message content.
 * @returns Its text blocks joined.
 */
function textOf(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/**
 * The reasoning block to replay at the head of an assistant turn: the turn's
 * `reasoning` text with the Bedrock signature its tool calls carry. A model
 * that reasons before calling tools (Claude with thinking enabled) rejects a
 * tool loop whose replayed turn lost its signed reasoning.
 *
 * @param message - An assistant message.
 * @returns The reasoning block, or `undefined` when there is no signed reasoning to replay.
 */
function replayedReasoning(message: ChatMessage): BedrockContentBlock | undefined {
  if (!message.reasoning || typeof message.content === 'string') return undefined
  for (const block of message.content) {
    if (
      block.type === 'tool_use' &&
      block.signature?.startsWith(BEDROCK_REASONING_SIGNATURE_PREFIX)
    ) {
      const signature = block.signature.slice(BEDROCK_REASONING_SIGNATURE_PREFIX.length)
      if (signature) {
        return { reasoningContent: { reasoningText: { text: message.reasoning, signature } } }
      }
    }
  }
  return undefined
}

/**
 * Convert the conversation to Converse `system` blocks and `messages`.
 *
 * System text (the `system` parameter, then every `system`-role message) goes
 * in `system`. Blank text is dropped (Converse rejects it), a message left
 * empty is skipped, consecutive messages of one role are merged, since
 * Converse expects user and assistant turns to alternate, and a conversation
 * that opens with the assistant gets {@link CONVERSATION_OPENER} as its first
 * user turn.
 *
 * @param messages - The conversation.
 * @param system - The system prompt.
 * @returns The system blocks and messages.
 */
export function toConverseMessages(
  messages: ChatMessage[],
  system: string | undefined,
): { system: BedrockSystemBlock[]; messages: BedrockMessage[] } {
  const systemBlocks: BedrockSystemBlock[] = []
  if (system?.trim()) systemBlocks.push({ text: system })
  const out: BedrockMessage[] = []
  const documentNames = new Set<string>()

  for (const message of messages) {
    if (message.role === 'system') {
      const text = textOf(message.content)
      if (text.trim()) systemBlocks.push({ text })
      continue
    }
    const content: BedrockContentBlock[] = []
    if (message.role === 'assistant') {
      const reasoning = replayedReasoning(message)
      if (reasoning) content.push(reasoning)
    }
    if (typeof message.content === 'string') {
      if (message.content.trim()) content.push({ text: message.content })
    } else {
      for (const block of message.content) {
        const converted = toConverseBlock(block, documentNames)
        if (converted) content.push(converted)
      }
    }
    if (content.length === 0) continue

    const previous = out[out.length - 1]
    if (previous && previous.role === message.role) {
      previous.content = orderBlocks([...previous.content, ...content])
    } else {
      out.push({ role: message.role, content: orderBlocks(content) })
    }
  }
  // Converse refuses a conversation that opens with the assistant ("A
  // conversation must start with a user message") — the shape a stored
  // greeting gives every chat history. Open it with a neutral user turn
  // instead, so the greeting stays in context.
  if (out[0]?.role === 'assistant') {
    out.unshift({ role: 'user', content: [{ text: CONVERSATION_OPENER }] })
  }
  return { system: systemBlocks, messages: out }
}

/**
 * Build the Converse `toolConfig`.
 *
 * @param params - The caller's chat parameters.
 * @returns The tool configuration, or `undefined` when no tools were passed.
 */
function toToolConfig(params: ChatParams): BedrockToolConfig | undefined {
  if (!params.tools?.length) return undefined
  const tools: BedrockTool[] = params.tools.map((tool) => ({
    toolSpec: {
      name: tool.name,
      // Converse refuses an empty description, so a blank one is left out.
      ...(tool.description.trim() ? { description: tool.description } : {}),
      inputSchema: { json: tool.parameters },
    },
  }))
  if (params.cacheControl) tools.push({ cachePoint: { type: 'default' } })

  const config: BedrockToolConfig = { tools }
  if (params.toolChoice === 'required') {
    config.toolChoice = { any: {} }
  } else if (typeof params.toolChoice === 'object') {
    config.toolChoice = { tool: { name: params.toolChoice.name } }
  }
  return config
}

/**
 * Build `requestMetadata`: the caller's `extraBody.requestMetadata` string
 * entries, plus this call's correlation id (`molRequestId`) and the opaque end
 * user id (`endUserId`). Bedrock records it with the invocation (filterable in
 * model invocation logs); a value outside its character set is left out
 * rather than failing the request.
 *
 * @param extra - `extraBody.requestMetadata`, if any.
 * @param params - The caller's chat parameters.
 * @param requestId - The per-call correlation id.
 * @returns The metadata, or `undefined` when nothing is sendable.
 */
function toRequestMetadata(
  extra: unknown,
  params: ChatParams,
  requestId: string,
): Record<string, string> | undefined {
  const metadata: Record<string, string> = {}
  const candidates: Array<[string, unknown]> = [
    ...(isRecord(extra) ? Object.entries(extra) : []),
    ['molRequestId', requestId],
    ['endUserId', params.endUserId],
  ]
  for (const [key, value] of candidates) {
    if (typeof value === 'string' && REQUEST_METADATA_VALUE.test(value)) metadata[key] = value
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined
}

/**
 * Build the JSON body of a Converse / ConverseStream request.
 *
 * `extraBody` is the BASE: its keys are merged at the body root
 * (`additionalModelRequestFields`, `guardrailConfig`, `performanceConfig`, …),
 * and its `inferenceConfig` and `requestMetadata` objects are merged INTO the
 * bond's own (so `extraBody.inferenceConfig.topP` is kept). The bond's
 * structural fields — `messages`, `system`, `toolConfig`, `maxTokens`, and
 * `temperature` / `stopSequences` when set — are applied after and win.
 *
 * @param params - The caller's chat parameters.
 * @param options - The resolved token limit, temperature and correlation id.
 * @returns The request body.
 */
export function buildConverseRequest(
  params: ChatParams,
  options: ConverseRequestOptions,
): BedrockConverseRequest {
  const extra: Record<string, unknown> = { ...(params.extraBody ?? {}) }
  const extraInference = extra.inferenceConfig
  const extraMetadata = extra.requestMetadata
  delete extra.inferenceConfig
  delete extra.requestMetadata

  const { system, messages } = toConverseMessages(params.messages, params.system)
  if (params.cacheControl && system.length > 0) system.push({ cachePoint: { type: 'default' } })

  const stopSequences = (params.stop ?? [])
    .filter((sequence) => sequence.length > 0)
    .slice(0, BEDROCK_MAX_STOP_SEQUENCES)
  const inferenceConfig: BedrockInferenceConfig = {
    ...(isRecord(extraInference) ? extraInference : {}),
    maxTokens: options.maxTokens,
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(stopSequences.length > 0 ? { stopSequences } : {}),
  }

  const toolConfig = toToolConfig(params)
  const requestMetadata = toRequestMetadata(extraMetadata, params, options.requestId)
  return {
    ...extra,
    messages,
    ...(system.length > 0 ? { system } : {}),
    inferenceConfig,
    ...(toolConfig ? { toolConfig } : {}),
    ...(requestMetadata ? { requestMetadata } : {}),
  }
}
