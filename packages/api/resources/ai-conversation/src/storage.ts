import { findMany, findOne, getPool, hasPool, query, withTransaction } from '@molecule/api-database'

import type { Conversation } from './types.js'

type ConversationRow = Omit<Conversation, 'messages' | 'aiContext'> & {
  messages: Conversation['messages'] | string
  aiContext: Conversation['aiContext'] | string
}

/** Decode JSONB values returned as text by SQLite and as objects by PostgreSQL. */
export function decodeConversation(row: ConversationRow): Conversation {
  const messages: unknown = decoded(row.messages)
  const aiContext: unknown = decoded(row.aiContext)
  return {
    ...row,
    messages: Array.isArray(messages) ? (messages as Conversation['messages']) : [],
    aiContext:
      aiContext && typeof aiContext === 'object' && !Array.isArray(aiContext)
        ? (aiContext as Conversation['aiContext'])
        : {},
  }
}

/** Parse text stored by SQL bonds and ignore malformed legacy data. */
function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch (_error) {
    return undefined
  }
}

/** Select the oldest conversation consistently where a project has legacy duplicates. */
export async function findConversation(projectId: string): Promise<Conversation | null> {
  const where = [{ field: 'projectId', operator: '=' as const, value: projectId }]
  const row = hasPool()
    ? (
        await findMany<ConversationRow>('conversations', {
          where,
          orderBy: [
            { field: 'createdAt', direction: 'asc' },
            { field: 'id', direction: 'asc' },
          ],
          limit: 1,
        })
      )[0]
    : await findOne<ConversationRow>('conversations', where)
  return row ? decodeConversation(row) : null
}

/** Serialize writes for one project without holding a lock while the model streams. */
export async function withProjectConversation<T>(
  projectId: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!hasPool() || !getPool().transaction) return work()
  return withTransaction(async () => {
    await query('UPDATE "projects" SET "updatedAt" = "updatedAt" WHERE "id" = $1', [projectId])
    return work()
  })
}

/** Re-read the exact conversation before persisting an assistant response. */
export async function findConversationById(
  projectId: string,
  id: string,
): Promise<Conversation | null> {
  const row = await findOne<ConversationRow>('conversations', [
    { field: 'id', operator: '=', value: id },
    { field: 'projectId', operator: '=', value: projectId },
  ])
  return row ? decodeConversation(row) : null
}
