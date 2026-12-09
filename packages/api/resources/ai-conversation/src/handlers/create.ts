import type { ChatMessage as AIChatMessage, ChatParams, ContentBlock } from '@molecule/api-ai'
import { getProvider as getAIProvider } from '@molecule/api-ai'
import { getAnalytics } from '@molecule/api-bond'
import { create as dbCreate, hasPool, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'

const analytics = getAnalytics()
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { ensureProjectAccess } from '../authorizers/authUser.js'
import {
  decodeConversation,
  findConversation,
  findConversationById,
  withProjectConversation,
} from '../storage.js'
import type { ChatAttachment, ChatMessage, Conversation, SendMessageInput } from '../types.js'

/**
 * Sends a message to a conversation and streams the AI response via SSE.
 * @param req - The request object.
 * @param res - The response object.
 */
export async function chat(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  // Defense-in-depth: fail closed even if the route's `authUser` middleware was
  // dropped — no authenticated owner, no AI call (cost abuse) and no IDOR. Runs
  // before any SSE headers are written, so a plain JSON 401/403 is still valid.
  if (!(await ensureProjectAccess(req, res))) {
    return
  }

  const projectId = req.params.projectId as string
  const input = (req.body ?? {}) as SendMessageInput

  logger.debug('Chat message received', { projectId })

  if (
    typeof input.message !== 'string' ||
    !input.message ||
    (input.model != null && typeof input.model !== 'string') ||
    (input.attachments !== undefined &&
      (!Array.isArray(input.attachments) ||
        input.attachments.some(
          (attachment) =>
            !attachment ||
            typeof attachment.mediaType !== 'string' ||
            typeof attachment.data !== 'string' ||
            (attachment.filename != null && typeof attachment.filename !== 'string'),
        )))
  ) {
    res.status(400).json({
      error: t('conversation.error.messageRequired', undefined, {
        defaultValue: 'message is required',
      }),
      errorKey: 'conversation.error.messageRequired',
    })
    return
  }

  const userMessage: ChatMessage = {
    role: 'user',
    content: input.message,
    timestamp: new Date().toISOString(),
  }

  const conversation = await withProjectConversation(projectId, async () => {
    const current = await findConversation(projectId)
    if (!current) {
      const result = await dbCreate<Conversation>('conversations', {
        projectId,
        messages: JSON.stringify([userMessage]),
        aiContext: JSON.stringify({}),
      })
      return decodeConversation(result.data!)
    }
    const messages = [...current.messages, userMessage]
    await updateById('conversations', current.id, {
      messages: JSON.stringify(messages),
      updatedAt: new Date().toISOString(),
    })
    return { ...current, messages }
  })

  analytics
    .track({
      name: 'conversation.message_sent',
      properties: { projectId, conversationId: conversation.id },
    })
    .catch((error) => {
      logger.debug('conversation.message_sent analytics track failed', {
        error,
        projectId,
        conversationId: conversation.id,
      })
    })

  // SSE streaming
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()

  // Send the conversation ID so the client can track it
  res.write(`data: ${JSON.stringify({ type: 'conversation', id: conversation.id })}\n\n`)

  const aiProvider = getAIProvider()
  if (!aiProvider) {
    logger.warn('AI provider not configured')
    res.write(
      `data: ${JSON.stringify({ type: 'error', message: t('conversation.error.aiNotConfigured', undefined, { defaultValue: 'AI provider not configured' }), errorKey: 'conversation.error.aiNotConfigured' })}\n\n`,
    )
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`)
    res.end()
    return
  }

  // Build AI message history from conversation
  const aiMessages: AIChatMessage[] = conversation.messages.map((m) => ({
    role: m.role,
    content: m.content,
  }))

  // Convert attachments on the current user message to ContentBlock[]
  if (input.attachments?.length) {
    const lastMsg = aiMessages[aiMessages.length - 1]
    const blocks: ContentBlock[] = []
    if (lastMsg.content) {
      blocks.push({ type: 'text', text: lastMsg.content as string })
    }
    for (const att of input.attachments) {
      blocks.push(attachmentToBlock(att))
    }
    lastMsg.content = blocks
  }

  const chatParams: ChatParams = {
    messages: aiMessages,
    ...(typeof conversation.aiContext.system === 'string'
      ? { system: conversation.aiContext.system }
      : {}),
    ...(input.model ? { model: input.model } : {}),
    stream: true,
  }

  let aborted = false
  const transport = res as MoleculeResponse & { on?(event: 'close', listener: () => void): void }
  const onClose = (): void => {
    aborted = true
  }
  if (transport.on) transport.on('close', onClose)
  else req.on?.('close', onClose)

  let assistantText = ''
  const toolCalls: ChatMessage['toolCalls'] = []
  let inputTokens = 0
  let outputTokens = 0

  try {
    for await (const event of aiProvider.chat(chatParams)) {
      if (aborted) break

      switch (event.type) {
        case 'text':
          assistantText += event.content
          res.write(`data: ${JSON.stringify(event)}\n\n`)
          break
        case 'tool_use':
          toolCalls!.push({
            id: event.id,
            name: event.name,
            input: event.input,
          })
          res.write(`data: ${JSON.stringify(event)}\n\n`)
          break
        case 'usage':
        case 'done': {
          const usage = (event as Record<string, unknown>).usage as
            { inputTokens?: number; outputTokens?: number } | undefined
          if (usage) {
            inputTokens = usage.inputTokens ?? 0
            outputTokens = usage.outputTokens ?? 0
          }
          if (event.type === 'done') res.write(`data: ${JSON.stringify(event)}\n\n`)
          break
        }
        case 'error':
          res.write(`data: ${JSON.stringify(event)}\n\n`)
          break
      }
    }
  } catch (err) {
    const message = t('conversation.error.streamError', undefined, {
      defaultValue: 'AI streaming error',
    })
    const errorKey = 'conversation.error.streamError'
    logger.error('AI streaming error', {
      conversationId: conversation.id,
      errorType: err instanceof Error ? err.name : typeof err,
    })
    analytics
      .track({ name: 'conversation.ai_error', properties: { conversationId: conversation.id } })
      .catch((error) => {
        logger.debug('conversation.ai_error analytics track failed', {
          error,
          conversationId: conversation.id,
        })
      })
    if (!aborted) {
      res.write(`data: ${JSON.stringify({ type: 'error', message, errorKey })}\n\n`)
    }
  }

  // Track AI response completion with token usage
  if (!aborted && (inputTokens > 0 || outputTokens > 0)) {
    analytics
      .track({
        name: 'conversation.ai_response',
        properties: {
          projectId,
          conversationId: conversation.id,
          model: input.model,
          inputTokens,
          outputTokens,
          toolCallCount: toolCalls!.length,
        },
      })
      .catch((error) => {
        logger.debug('conversation.ai_response analytics track failed', {
          error,
          projectId,
          conversationId: conversation.id,
        })
      })
  }

  // Save assistant message to conversation
  if (assistantText || toolCalls!.length > 0) {
    const assistantMessage: ChatMessage = {
      role: 'assistant',
      content: assistantText,
      timestamp: new Date().toISOString(),
      ...(toolCalls!.length > 0 ? { toolCalls } : {}),
    }
    await withProjectConversation(projectId, async () => {
      const current = hasPool()
        ? await findConversationById(projectId, conversation.id)
        : conversation
      if (current) {
        await updateById('conversations', current.id, {
          messages: JSON.stringify([...current.messages, assistantMessage]),
          updatedAt: new Date().toISOString(),
        })
      }
    })
  }

  if (!aborted) {
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`)
    res.end()
  }
}

/**
 * Maps a chat attachment to the appropriate `ContentBlock` type based on MIME type.
 * @param att - The attachment to convert.
 * @returns A typed content block for the AI provider.
 */
function attachmentToBlock(att: ChatAttachment): ContentBlock {
  if (att.mediaType.startsWith('image/')) {
    return { type: 'image', mediaType: att.mediaType, data: att.data }
  }
  if (att.mediaType === 'application/pdf') {
    return { type: 'document', mediaType: att.mediaType, data: att.data, filename: att.filename }
  }
  if (att.mediaType.startsWith('audio/')) {
    return { type: 'audio', mediaType: att.mediaType, data: att.data }
  }
  if (att.mediaType.startsWith('video/')) {
    return { type: 'video', mediaType: att.mediaType, data: att.data }
  }
  return { type: 'text', text: `[Unsupported attachment: ${att.filename ?? att.mediaType}]` }
}
