/**
 * Tests for the in-memory session store.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { createMemorySessionStore } from '../memory-store.js'
import type { ImpersonationSessionRecord } from '../types.js'

const record = (
  overrides: Partial<ImpersonationSessionRecord> = {},
): ImpersonationSessionRecord => ({
  id: '0b6f1a52-2f4e-4a8c-9a49-2f7e8f1c0d11',
  actorId: 'admin-1',
  targetUserId: 'user-7',
  reason: 'Ticket #4821',
  startedAt: '2026-12-17T10:00:00.000Z',
  expiresAt: '2026-12-17T10:30:00.000Z',
  endedAt: null,
  endedBy: null,
  tokenHash: 'a'.repeat(64),
  ipAddress: null,
  userAgent: null,
  ...overrides,
})

describe('createMemorySessionStore', () => {
  it('finds an inserted record by id', async () => {
    const store = createMemorySessionStore()
    await store.insert(record())

    await expect(store.findById(record().id)).resolves.toEqual(record())
    await expect(store.findById('unknown')).resolves.toBeNull()
  })

  it('refuses a second record with the same id', async () => {
    const store = createMemorySessionStore()
    await store.insert(record())

    await expect(store.insert(record({ actorId: 'admin-2' }))).rejects.toThrow(/already exists/)
  })

  it('returns copies, so callers cannot change stored records', async () => {
    const store = createMemorySessionStore()
    const original = record()
    await store.insert(original)
    original.actorId = 'mutated-after-insert'

    const found = await store.findById(record().id)
    if (!found) throw new Error('expected a record')
    found.endedAt = '2026-12-17T10:01:00.000Z'
    const [listed] = await store.listOpen()
    if (!listed) throw new Error('expected a listed record')
    listed.tokenHash = 'b'.repeat(64)

    await expect(store.findById(record().id)).resolves.toEqual(record())
  })

  it('ends an open record exactly once and forgets it', async () => {
    const store = createMemorySessionStore()
    await store.insert(record())

    await expect(
      store.markEnded(record().id, '2026-12-17T10:05:00.000Z', 'admin-1'),
    ).resolves.toEqual(record({ endedAt: '2026-12-17T10:05:00.000Z', endedBy: 'admin-1' }))
    await expect(store.markEnded(record().id, '2026-12-17T10:06:00.000Z', null)).resolves.toBeNull()
    await expect(store.findById(record().id)).resolves.toBeNull()
    await expect(store.listOpen()).resolves.toEqual([])
  })

  it('returns null when ending an unknown record', async () => {
    await expect(createMemorySessionStore().markEnded('unknown', 'x', null)).resolves.toBeNull()
  })

  it('lists open records filtered by actor and target', async () => {
    const store = createMemorySessionStore()
    const a = record({ id: '00000000-0000-4000-8000-000000000001' })
    const b = record({ id: '00000000-0000-4000-8000-000000000002', actorId: 'admin-2' })
    const c = record({ id: '00000000-0000-4000-8000-000000000003', targetUserId: 'user-8' })
    await store.insert(a)
    await store.insert(b)
    await store.insert(c)

    await expect(store.listOpen()).resolves.toEqual([a, b, c])
    await expect(store.listOpen({ actorId: 'admin-1' })).resolves.toEqual([a, c])
    await expect(store.listOpen({ targetUserId: 'user-8' })).resolves.toEqual([c])
    await expect(store.listOpen({ actorId: 'admin-2', targetUserId: 'user-8' })).resolves.toEqual(
      [],
    )
  })
})
