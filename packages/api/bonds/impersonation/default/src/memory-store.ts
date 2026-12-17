/**
 * In-memory impersonation session store.
 *
 * @module
 */

import type {
  ImpersonationSessionFilter,
  ImpersonationSessionRecord,
  ImpersonationSessionStore,
} from './types.js'

/**
 * Creates an in-memory session store. Sessions live in this process only: a
 * restart ends every session (the safe direction), and API instances behind
 * a load balancer do not share them. Ended sessions are dropped at once; the
 * audit trail is the lasting record.
 *
 * @returns A new, empty store.
 */
export const createMemorySessionStore = (): ImpersonationSessionStore => {
  const records = new Map<string, ImpersonationSessionRecord>()

  return {
    async insert(record: ImpersonationSessionRecord): Promise<void> {
      if (records.has(record.id)) {
        throw new Error(`Impersonation session ${record.id} already exists.`)
      }
      records.set(record.id, { ...record })
    },

    async findById(id: string): Promise<ImpersonationSessionRecord | null> {
      const record = records.get(id)
      return record ? { ...record } : null
    },

    async markEnded(
      id: string,
      endedAt: string,
      endedBy: string | null,
    ): Promise<ImpersonationSessionRecord | null> {
      const record = records.get(id)
      if (!record || record.endedAt !== null) {
        return null
      }
      records.delete(id)
      return { ...record, endedAt, endedBy }
    },

    async listOpen(filter: ImpersonationSessionFilter = {}): Promise<ImpersonationSessionRecord[]> {
      const open: ImpersonationSessionRecord[] = []
      for (const record of records.values()) {
        if (record.endedAt !== null) continue
        if (filter.actorId !== undefined && record.actorId !== filter.actorId) continue
        if (filter.targetUserId !== undefined && record.targetUserId !== filter.targetUserId) {
          continue
        }
        open.push({ ...record })
      }
      return open
    },
  }
}
