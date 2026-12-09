/**
 * Message resource business logic.
 *
 * Uses the bonded storage to persist messages and unread counts atomically.
 * Realtime broadcast is delegated to
 * `@molecule/api-realtime` and is no-op when no realtime provider is
 * bonded.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  count,
  create as dbCreate,
  type DatabasePool,
  findById,
  findMany,
  findOne,
  getPool,
  hasPool,
  query,
  updateById,
  withTransaction,
} from '@molecule/api-database'
import type * as ApiRealtime from '@molecule/api-realtime'

import { storedId } from './storage-id.js'

let cachedRealtimeModule: Promise<typeof ApiRealtime | null> | null = null

/** Load optional `@molecule/api-realtime` once when installed and bonded. */
async function getOptionalRealtime(): Promise<typeof ApiRealtime | null> {
  if (!cachedRealtimeModule) {
    cachedRealtimeModule = import('@molecule/api-realtime').catch((_error) => null)
  }
  const mod = await cachedRealtimeModule
  if (!mod || !mod.hasProvider()) return null
  return mod
}

import {
  type ListMessagesOptions,
  type Message,
  MESSAGE_REALTIME_EVENTS,
  type MessageAttachment,
  type Thread,
  threadRoomId,
} from './types.js'

const THREADS_TABLE = 'message_threads'
const MESSAGES_TABLE = 'messages'

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200
const sqlPools = new WeakMap<DatabasePool, Promise<'postgresql' | 'sqlite' | null>>()

/** Use the same attachment array with SQL drivers that return JSON as text. */
function messageRecord(message: Message): Message {
  let attachments: unknown = message.attachments
  if (attachments === undefined || Array.isArray(attachments)) return message
  if (typeof attachments === 'string') {
    try {
      attachments = JSON.parse(attachments) as unknown
    } catch (_error) {
      attachments = []
    }
  }
  return { ...message, attachments: Array.isArray(attachments) ? attachments : [] }
}

/** Cache the dialect of the bound pool without changing its settings. */
async function sqlDialect(): Promise<'postgresql' | 'sqlite' | null> {
  if (!hasPool()) return null
  const pool = getPool()
  const cached = sqlPools.get(pool)
  if (cached) return cached
  const detection = pool.query<{ version: string }>('SELECT version() AS version').then(
    (result) => (result.rows[0]?.version?.includes('PostgreSQL') ? ('postgresql' as const) : null),
    (error: unknown) => {
      if (error instanceof Error && /no such function: version/i.test(error.message))
        return 'sqlite' as const
      sqlPools.delete(pool)
      throw error
    },
  )
  sqlPools.set(pool, detection)
  return detection
}

/** Run a message write with its row locked until commit. */
async function storeWrite<T>(
  table: typeof THREADS_TABLE | typeof MESSAGES_TABLE,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!hasPool() || !getPool().transaction) return work()
  const engine = await sqlDialect()
  return withTransaction(async () => {
    if (engine === 'postgresql') {
      await query(`SELECT "id" FROM "${table}" WHERE "id" = $1 FOR UPDATE`, [id])
    } else if (engine === 'sqlite') {
      await query(`UPDATE "${table}" SET "id" = "id" WHERE 1 = 0`)
    }
    return work()
  })
}

/**
 * Canonicalises a (a, b) participant pair so that the lexicographically
 * smaller value is always returned first. This guarantees `(x, y)` and
 * `(y, x)` resolve to the same {@link Thread} row.
 *
 * @param a - First participant ID.
 * @param b - Second participant ID.
 * @returns A tuple `[participantAId, participantBId]` in canonical order.
 * @throws {Error} If `a` and `b` refer to the same participant.
 */
export function canonicaliseParticipants(a: string, b: string): [string, string] {
  if (a === b) {
    throw new Error('Cannot create a 1:1 thread with the same participant on both sides')
  }
  return a < b ? [a, b] : [b, a]
}

/**
 * Looks up the canonical thread between two participants, creating it
 * lazily if none exists.
 *
 * @param a - First participant user ID.
 * @param b - Second participant user ID.
 * @returns The existing or newly-created thread.
 */
export async function getOrCreateThread(a: string, b: string): Promise<Thread> {
  const [participantAId, participantBId] = canonicaliseParticipants(a, b)
  if (await sqlDialect()) {
    const result = await query<Thread>(
      `INSERT INTO "message_threads" ("id", "participantAId", "participantBId") VALUES ($1, $2, $3)
       ON CONFLICT ("participantAId", "participantBId") DO UPDATE
       SET "participantAId" = EXCLUDED."participantAId" RETURNING *`,
      [randomUUID(), participantAId, participantBId],
    )
    if (!result.rows[0]) throw new Error('Failed to create message thread')
    return result.rows[0]
  }

  const existing = await findOne<Thread>(THREADS_TABLE, [
    { field: 'participantAId', operator: '=', value: participantAId },
    { field: 'participantBId', operator: '=', value: participantBId },
  ])

  if (existing) return existing

  const result = await dbCreate<Thread>(THREADS_TABLE, {
    participantAId,
    participantBId,
    lastMessageAt: null,
    unreadCountA: 0,
    unreadCountB: 0,
  })

  if (!result.data) {
    throw new Error('Failed to create message thread')
  }
  return result.data
}

/**
 * Retrieves a thread by ID.
 *
 * @param threadId - The thread ID.
 * @returns The thread, or `null` if not found.
 */
export async function getThreadById(threadId: string): Promise<Thread | null> {
  const id = storedId(threadId)
  return id === null ? null : findById<Thread>(THREADS_TABLE, id)
}

/**
 * Lists threads a participant is part of, ordered by most recent activity.
 *
 * @param participantId - The user ID to list threads for.
 * @param options - Pagination options.
 * @returns Array of threads in descending `lastMessageAt` order.
 */
export async function listThreadsForParticipant(
  participantId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<Thread[]> {
  const limit = clampLimit(options.limit, DEFAULT_PAGE_SIZE)
  const offset = options.offset ?? 0
  if (await sqlDialect()) {
    const result = await query<Thread>(
      `SELECT * FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1
       ORDER BY "lastMessageAt" DESC NULLS LAST, "id" DESC LIMIT $2 OFFSET $3`,
      [participantId, limit, offset],
    )
    return result.rows
  }

  // Two queries unioned in memory because most DataStore backends do not
  // expose OR filters on the abstract interface.
  const [asA, asB] = await Promise.all([
    findMany<Thread>(THREADS_TABLE, {
      where: [{ field: 'participantAId', operator: '=', value: participantId }],
      orderBy: [{ field: 'lastMessageAt', direction: 'desc' }],
      limit: limit + offset,
    }),
    findMany<Thread>(THREADS_TABLE, {
      where: [{ field: 'participantBId', operator: '=', value: participantId }],
      orderBy: [{ field: 'lastMessageAt', direction: 'desc' }],
      limit: limit + offset,
    }),
  ])

  const merged = [...asA, ...asB].sort((x, y) => {
    const xt = x.lastMessageAt ?? ''
    const yt = y.lastMessageAt ?? ''
    if (xt === yt) return x.id < y.id ? 1 : -1
    return xt < yt ? 1 : -1
  })

  return merged.slice(offset, offset + limit)
}

/**
 * Sends a message in a thread. Updates `lastMessageAt` and bumps the
 * recipient's `unreadCount*` counter, then broadcasts the new message
 * over the bonded realtime provider (if any).
 *
 * @param threadId - The target thread ID.
 * @param senderId - The sending participant's user ID.
 * @param body - Message body. Must be non-empty after trimming.
 * @param attachments - Optional attachment list.
 * @returns The persisted message.
 * @throws {Error} If the thread does not exist, the sender is not a
 *   participant, or the body is empty.
 */
export async function sendMessage(
  threadId: string,
  senderId: string,
  body: string,
  attachments: MessageAttachment[] = [],
): Promise<Message> {
  if (!body || !body.trim()) {
    throw new Error('Message body must be non-empty')
  }

  const id = storedId(threadId)
  if (id === null) throw new Error(`Thread not found: ${threadId}`)
  const message = await storeWrite(THREADS_TABLE, id, async () => {
    const thread = await findById<Thread>(THREADS_TABLE, id)
    if (!thread) throw new Error(`Thread not found: ${threadId}`)
    if (senderId !== thread.participantAId && senderId !== thread.participantBId) {
      throw new Error('Sender is not a participant in this thread')
    }

    const now = new Date().toISOString()
    const result = await dbCreate<Message>(MESSAGES_TABLE, {
      threadId: id,
      senderId,
      body,
      attachments,
      createdAt: now,
      editedAt: null,
      deletedAt: null,
    })
    if (!result.data) throw new Error('Failed to persist message')

    const recipientField = senderId === thread.participantAId ? 'unreadCountB' : 'unreadCountA'
    await updateById(THREADS_TABLE, id, {
      lastMessageAt: now,
      [recipientField]: Number(thread[recipientField]) + 1,
      updatedAt: now,
    })
    return messageRecord(result.data)
  })

  // Optional realtime broadcast — silently no-ops without a bonded provider.
  const realtime = await getOptionalRealtime()
  if (realtime) {
    try {
      await realtime.broadcast(threadRoomId(id), MESSAGE_REALTIME_EVENTS.messageSent, message)
    } catch (_error) {
      // Realtime delivery is best-effort; persistence already succeeded.
    }
  }

  return message
}

/**
 * Marks a thread as read for the given participant and resets their
 * unread counter to zero. Broadcasts a `message:read` event.
 *
 * @param threadId - The thread ID.
 * @param readerId - The participant user ID marking the thread as read.
 * @throws {Error} If the thread does not exist or the reader is not a
 *   participant.
 */
export async function markRead(threadId: string, readerId: string): Promise<void> {
  const id = storedId(threadId)
  if (id === null) throw new Error(`Thread not found: ${threadId}`)
  const now = await storeWrite(THREADS_TABLE, id, async () => {
    const thread = await findById<Thread>(THREADS_TABLE, id)
    if (!thread) throw new Error(`Thread not found: ${threadId}`)
    if (readerId !== thread.participantAId && readerId !== thread.participantBId) {
      throw new Error('Reader is not a participant in this thread')
    }

    const readAt = new Date().toISOString()
    const counterField = readerId === thread.participantAId ? 'unreadCountA' : 'unreadCountB'
    await updateById(THREADS_TABLE, id, { [counterField]: 0, updatedAt: readAt })
    return readAt
  })

  const realtime = await getOptionalRealtime()
  if (realtime) {
    try {
      await realtime.broadcast(threadRoomId(id), MESSAGE_REALTIME_EVENTS.messageRead, {
        threadId: id,
        readerId,
        readAt: now,
      })
    } catch (_error) {
      // Best-effort; read-state is updated, broadcast failure is non-critical.
    }
  }
}

/**
 * Lists messages in a thread, newest first. Soft-deleted messages are
 * still returned (with `deletedAt` set) so clients can render
 * "this message was deleted" placeholders.
 *
 * @param threadId - The thread ID.
 * @param options - Pagination options. `before` returns messages strictly
 *   older than the given ISO timestamp; `limit` is clamped to 200.
 * @returns Array of messages, newest first.
 */
export async function listMessages(
  threadId: string,
  options: ListMessagesOptions = {},
): Promise<Message[]> {
  const limit = clampLimit(options.limit, DEFAULT_PAGE_SIZE)
  const id = storedId(threadId)
  if (id === null) return []

  const where: Array<{ field: string; operator: '=' | '<'; value: unknown }> = [
    { field: 'threadId', operator: '=', value: id },
  ]
  if (options.before) {
    where.push({ field: 'createdAt', operator: '<', value: options.before })
  }

  const rows = await findMany<Message>(MESSAGES_TABLE, {
    where,
    orderBy: [
      { field: 'createdAt', direction: 'desc' },
      { field: 'id', direction: 'desc' },
    ],
    limit,
  })
  return rows.map(messageRecord)
}

/**
 * Edits an existing message body. Only the original sender may edit.
 *
 * @param messageId - The message ID.
 * @param senderId - The user ID claiming to be the message author.
 * @param body - New non-empty message body.
 * @returns The updated message, or `null` if not found / not authorised.
 */
export async function editMessage(
  messageId: string,
  senderId: string,
  body: string,
): Promise<Message | null> {
  if (!body || !body.trim()) {
    throw new Error('Message body must be non-empty')
  }

  const id = storedId(messageId)
  if (id === null) return null
  return storeWrite(MESSAGES_TABLE, id, async () => {
    const existing = await findById<Message>(MESSAGES_TABLE, id)
    if (!existing || existing.senderId !== senderId || existing.deletedAt) return null

    const result = await updateById<Message>(MESSAGES_TABLE, id, {
      body,
      editedAt: new Date().toISOString(),
    })
    return result.data ? messageRecord(result.data) : null
  })
}

/**
 * Soft-deletes a message. Only the original sender may delete.
 *
 * @param messageId - The message ID.
 * @param senderId - The user ID claiming to be the message author.
 * @returns `true` if the message was soft-deleted, `false` if not found
 *   or not authorised.
 */
export async function deleteMessage(messageId: string, senderId: string): Promise<boolean> {
  const id = storedId(messageId)
  if (id === null) return false
  return storeWrite(MESSAGES_TABLE, id, async () => {
    const existing = await findById<Message>(MESSAGES_TABLE, id)
    if (!existing || existing.senderId !== senderId || existing.deletedAt) return false

    await updateById(MESSAGES_TABLE, id, {
      deletedAt: new Date().toISOString(),
      body: '',
      attachments: [],
    })
    return true
  })
}

/**
 * Counts unread messages for a participant across all of their threads.
 *
 * @param participantId - The participant user ID.
 * @returns Total unread message count across every thread.
 */
export async function getTotalUnreadCount(participantId: string): Promise<number> {
  if (await sqlDialect()) {
    const result = await query<{ total: string | number }>(
      `SELECT COALESCE(SUM(CASE WHEN "participantAId" = $1 THEN "unreadCountA" ELSE "unreadCountB" END), 0) AS total
       FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1`,
      [participantId],
    )
    return Number(result.rows[0]?.total ?? 0)
  }
  const [asA, asB] = await Promise.all([
    findMany<Thread>(THREADS_TABLE, {
      where: [{ field: 'participantAId', operator: '=', value: participantId }],
      limit: 1000,
    }),
    findMany<Thread>(THREADS_TABLE, {
      where: [{ field: 'participantBId', operator: '=', value: participantId }],
      limit: 1000,
    }),
  ])

  const total =
    asA.reduce((sum, t) => sum + (t.unreadCountA ?? 0), 0) +
    asB.reduce((sum, t) => sum + (t.unreadCountB ?? 0), 0)

  return total
}

/**
 * Counts the messages persisted in a thread (including soft-deleted).
 *
 * @param threadId - The thread ID.
 * @returns Total stored message count.
 */
export async function countMessages(threadId: string): Promise<number> {
  const id = storedId(threadId)
  return id === null ? 0 : count(MESSAGES_TABLE, [{ field: 'threadId', operator: '=', value: id }])
}

/**
 * Clamps a caller-supplied page-size to `[1, MAX_PAGE_SIZE]`, falling back to `fallback` when absent or invalid.
 */
function clampLimit(value: number | undefined, fallback: number): number {
  if (!value || value <= 0) return fallback
  return Math.min(value, MAX_PAGE_SIZE)
}
