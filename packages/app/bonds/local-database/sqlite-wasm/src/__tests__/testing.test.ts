import { afterEach, describe, expect, it } from 'vitest'

import {
  LocalDbError,
  type LocalDbMigration,
  openLocalDatabase,
  setProvider,
} from '@molecule/app-local-database'

import { createMemoryProvider, type MemoryLocalDatabaseProvider } from '../testing.js'

const m1: LocalDbMigration = {
  version: 1,
  name: 'messages',
  statements: [
    'CREATE TABLE messages (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL)',
    'CREATE VIRTUAL TABLE messages_fts USING fts5(subject, body)',
  ],
}

const m2: LocalDbMigration = {
  version: 2,
  name: 'add-flag',
  statements: ['ALTER TABLE messages ADD COLUMN starred INTEGER NOT NULL DEFAULT 0'],
}

let provider: MemoryLocalDatabaseProvider | null = null

afterEach(async () => {
  if (provider) {
    await provider.dispose()
    provider = null
  }
})

describe('sqlite-wasm /testing createMemoryProvider', () => {
  it('runs real SQLite + FTS5 queries, transactions, and rollbacks through the bond', async () => {
    provider = createMemoryProvider()
    setProvider(provider)

    const db = await openLocalDatabase({ name: 'user-1', migrations: [m1] })
    const info = await db.info()
    expect(info).toMatchObject({
      name: 'user-1',
      backend: 'memory',
      persistent: false,
      fts5: true,
      schemaVersion: 1,
      role: 'owner',
    })

    await db.transaction(async (tx) => {
      await tx.exec('INSERT INTO messages (subject, body) VALUES (?, ?)', [
        'Quarterly sync',
        'Budget attached',
      ])
      await tx.exec('INSERT INTO messages_fts (subject, body) VALUES (?, ?)', [
        'Quarterly sync',
        'Budget attached',
      ])
    })

    await expect(
      db.transaction(async (tx) => {
        await tx.exec('INSERT INTO messages (subject, body) VALUES (?, ?)', ['Rolled back', 'Nope'])
        throw new Error('abort tx')
      }),
    ).rejects.toThrow('abort tx')

    const rows = await db.query<{ subject: string }>('SELECT subject FROM messages')
    expect(rows).toEqual([{ subject: 'Quarterly sync' }])

    const ftsRows = await db.query<{ subject: string }>(
      "SELECT subject FROM messages_fts WHERE messages_fts MATCH 'budget'",
    )
    expect(ftsRows).toEqual([{ subject: 'Quarterly sync' }])
  })

  it('preserves data across close() + reopen and applies incremental migrations', async () => {
    provider = createMemoryProvider()
    const first = await provider.open({ name: 'account-a', migrations: [m1] })
    await first.exec('INSERT INTO messages (subject, body) VALUES (?, ?)', ['Hello', 'World'])
    await first.close()

    await expect(first.query('SELECT * FROM messages')).rejects.toMatchObject({ code: 'closed' })

    const second = await provider.open({ name: 'account-a', migrations: [m1, m2] })
    expect((await second.info()).schemaVersion).toBe(2)
    expect(
      await second.query<{ subject: string; starred: number }>(
        'SELECT subject, starred FROM messages',
      ),
    ).toEqual([{ subject: 'Hello', starred: 0 }])

    // Reopening with an older migration list rejects with schema-too-new.
    await expect(provider.open({ name: 'account-a', migrations: [m1] })).rejects.toMatchObject({
      code: 'schema-too-new',
    })
  })

  it('serializes concurrent handles and notifies every handle on destroy()', async () => {
    provider = createMemoryProvider()
    const a = await provider.open({ name: 'shared-db', migrations: [m1] })
    const b = await provider.open({ name: 'shared-db' })
    expect((await a.info()).role).toBe('owner')
    expect((await b.info()).role).toBe('follower')

    const eventsA: string[] = []
    const eventsB: string[] = []
    a.subscribe((e) => eventsA.push(e.type))
    b.subscribe((e) => eventsB.push(e.type))

    await a.exec('INSERT INTO messages (subject, body) VALUES (?, ?)', ['From A', 'Body'])
    expect(await b.query<{ subject: string }>('SELECT subject FROM messages')).toEqual([
      { subject: 'From A' },
    ])

    await b.destroy()
    expect(eventsA).toEqual(['destroyed'])
    expect(eventsB).toEqual(['destroyed'])
    await expect(a.query('SELECT 1')).rejects.toThrow(LocalDbError)
    await expect(b.query('SELECT 1')).rejects.toThrow(LocalDbError)
  })
})
