/**
 * Testing helpers for `@molecule/app-local-database-sqlite-wasm`.
 *
 * - {@link createMemoryProvider}: runs the real `@sqlite.org/sqlite-wasm` Node
 *   build behind the real {@link serveSqlHost} queue in memory with no workers,
 *   so applications can test migrations, FTS5 queries, transactions, and
 *   multi-handle lifecycle in Vitest against real SQLite.
 * - {@link createTestProvider}: browser provider identical to `createProvider`,
 *   plus the `simulate` switches (`opfsBlocked`, `indexedDbBlocked`) kept out
 *   of the production entry point.
 *
 * @module
 */

import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm'

import {
  fromWire,
  type LocalDatabase,
  type LocalDatabaseEvent,
  type LocalDatabaseInfo,
  type LocalDatabaseProvider,
  LocalDbError,
  type LocalDbMigration,
  runMigrations,
  type SqlExecutor,
  type SqlParams,
  type SqlRow,
  type SqlRunResult,
  type SqlValue,
} from '@molecule/app-local-database'

import { openInMemory } from './engine-sqlite-wasm.js'
import { type HostScope, type Pipe, serveSqlHost } from './host.js'
import { storageKey } from './names.js'
import type {
  FromWorker,
  HostInfo,
  InitMessage,
  Op,
  QueryResult,
  Result,
  RunResult,
  Simulate,
  ToWorker,
} from './protocol.js'
import {
  createInternalProvider,
  type SqliteWasmDatabaseProvider,
  type SqliteWasmProviderOptions,
} from './provider.js'

export type { Simulate } from './protocol.js'

/** Options for {@link createTestProvider}, adding test-only failure switches. */
export interface SqliteWasmTestProviderOptions extends SqliteWasmProviderOptions {
  /** Force OPFS and/or IndexedDB failures inside the worker to test real fallback paths. */
  simulate?: Simulate
}

/** In-memory SQLite provider returned by {@link createMemoryProvider}. */
export interface MemoryLocalDatabaseProvider extends LocalDatabaseProvider {
  /** Closes and clears every in-memory database created by this provider instance. */
  dispose(): Promise<void>
}

let cachedSqlite3: Promise<Sqlite3Static> | null = null

const loadNodeSqlite3 = (): Promise<Sqlite3Static> => {
  cachedSqlite3 ??= sqlite3InitModule()
  return cachedSqlite3
}

/** In-process peer endpoint replacing a Web Worker / BroadcastChannel in Node tests. */
class InProcessPeer {
  private seq = 0
  private readonly waiting = new Map<
    number,
    { resolve: (result: Result) => void; reject: (error: LocalDbError) => void }
  >()
  private readonly messageHandlers = new Set<(message: FromWorker) => void>()
  deliver: (message: ToWorker) => void = () => undefined

  /** Delivers an incoming message from {@link serveSqlHost} to waiting callers and listeners. */
  receive(message: FromWorker): void {
    if (message.t === 'res') {
      const entry = this.waiting.get(message.id)
      this.waiting.delete(message.id)
      if (entry) {
        if (message.ok) entry.resolve(message.result)
        else entry.reject(fromWire(message.error))
      }
    }
    for (const handler of this.messageHandlers) handler(message)
  }

  /** Subscribes a listener to all messages emitted by the host. */
  onMessage(handler: (message: FromWorker) => void): () => void {
    this.messageHandlers.add(handler)
    return () => {
      this.messageHandlers.delete(handler)
    }
  }

  /** Resolves with the next incoming message matching `type`. */
  next(type: FromWorker['t']): Promise<FromWorker> {
    return new Promise((resolve) => {
      const off = this.onMessage((message) => {
        if (message.t !== type) return
        off()
        resolve(message)
      })
    })
  }

  /** Sends an RPC operation to the host and awaits its correlated response. */
  send<T extends Result = Result>(op: Op): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq
      this.waiting.set(id, {
        resolve: resolve as (result: Result) => void,
        reject,
      })
      this.deliver({ t: 'req', id, ...op })
    })
  }

  /** Rejects every pending request on this peer with `error`. */
  rejectAll(error: LocalDbError): void {
    for (const entry of this.waiting.values()) entry.reject(error)
    this.waiting.clear()
  }
}

/** Wraps an {@link InProcessPeer} as a microtask-queued {@link Pipe}. */
function createPipe(peer: InProcessPeer): Pipe {
  return {
    post: (message) => queueMicrotask(() => peer.receive(structuredClone(message))),
    listen: (handler) => {
      peer.deliver = (message) => queueMicrotask(() => handler(structuredClone(message)))
    },
    close: () => {
      peer.deliver = () => undefined
    },
  }
}

const toObjects = <T extends object>(result: QueryResult): T[] =>
  result.rows.map((row) => {
    const out: SqlRow = {}
    result.columns.forEach((column, index) => {
      out[column] = row[index] ?? null
    })
    return out as T
  })

interface MemoryDbEntry {
  name: string
  owner: InProcessPeer
  followers: Map<string, InProcessPeer>
  gone: Map<string, () => void>
  handles: Set<MemoryHandle>
  destroyed: boolean
  clientSeq: number
  schemaVersion: number
  attachFollower(): Promise<{ clientId: string; peer: InProcessPeer }>
  releaseFollower(clientId: string): void
  shutdown(): Promise<void>
}

/** {@link LocalDatabase} handle backed by an in-process {@link serveSqlHost} peer. */
class MemoryHandle implements LocalDatabase {
  readonly name: string
  private readonly listeners = new Set<(event: LocalDatabaseEvent) => void>()
  private closed: LocalDbError | null = null
  private readonly unsubPeer: () => void

  constructor(
    private readonly entry: MemoryDbEntry,
    private readonly peer: InProcessPeer,
    private readonly role: 'owner' | 'follower',
    private readonly clientId: string | null,
    private readonly onDestroy: () => void,
  ) {
    this.name = entry.name
    this.unsubPeer = peer.onMessage((message) => {
      if (message.t === 'destroyed') this.markDestroyed()
    })
  }

  /** Emits a lifecycle event to registered subscribers. */
  private emit(event: LocalDatabaseEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  /** Marks this handle destroyed, releases its follower slot, and notifies listeners. */
  markDestroyed(): void {
    if (this.closed) return
    this.closed = new LocalDbError('closed', 'The local database was destroyed.')
    this.unsubPeer()
    this.peer.rejectAll(this.closed)
    this.entry.handles.delete(this)
    if (this.clientId) this.entry.releaseFollower(this.clientId)
    this.emit({ type: 'destroyed' })
  }

  /** Sends an RPC operation if this handle is still open. */
  private send<T extends Result>(op: Op): Promise<T> {
    if (this.closed) return Promise.reject(this.closed)
    return this.peer.send<T>(op)
  }

  /** Returns a {@link SqlExecutor} scoped to the top-level queue or an active transaction id. */
  private executor(tx?: number): SqlExecutor {
    const scope = tx === undefined ? {} : { tx }
    return {
      exec: (sql: string, params?: SqlParams) =>
        this.send<SqlRunResult>({
          op: 'exec',
          sql,
          ...(params === undefined ? {} : { params }),
          ...scope,
        }),
      execMany: (sql: string, sets: readonly (readonly SqlValue[])[]) =>
        this.send<SqlRunResult>({ op: 'execMany', sql, sets, ...scope }),
      query: async <T extends object = SqlRow>(sql: string, params?: SqlParams) =>
        toObjects<T>(
          await this.send<QueryResult>({
            op: 'query',
            sql,
            ...(params === undefined ? {} : { params }),
            ...scope,
          }),
        ),
    }
  }

  /** Executes a non-query SQL statement. */
  exec(sql: string, params?: SqlParams): Promise<RunResult> {
    return this.executor().exec(sql, params)
  }

  /** Executes a parameterized statement once per parameter set. */
  execMany(sql: string, sets: readonly (readonly SqlValue[])[]): Promise<RunResult> {
    return this.executor().execMany(sql, sets)
  }

  /** Executes a query statement and returns typed rows. */
  query<T extends object = SqlRow>(sql: string, params?: SqlParams): Promise<T[]> {
    return this.executor().query<T>(sql, params)
  }

  /** Runs `fn` inside a serialized write transaction with automatic commit/rollback. */
  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const { tx } = await this.send<{ tx: number }>({ op: 'begin' })
    let value: T
    try {
      value = await fn(this.executor(tx))
    } catch (error) {
      await this.send({ op: 'rollback', tx }).catch((_rollbackError) => {
        // Transaction may already be rolled back if the handle was destroyed.
      })
      throw error
    }
    await this.send({ op: 'commit', tx })
    return value
  }

  /** Returns runtime metadata for this in-memory handle. */
  async info(): Promise<LocalDatabaseInfo> {
    const info = await this.send<HostInfo>({ op: 'info' })
    return {
      ...info,
      schemaVersion: Math.max(info.schemaVersion, this.entry.schemaVersion),
      role: this.role,
    }
  }

  /** Subscribes to lifecycle events on this handle. */
  subscribe(listener: (event: LocalDatabaseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Closes this handle while keeping the underlying in-memory database alive for reopen tests. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = new LocalDbError('closed', 'The local database handle is closed.')
    this.unsubPeer()
    this.peer.rejectAll(this.closed)
    this.entry.handles.delete(this)
    if (this.clientId) this.entry.releaseFollower(this.clientId)
  }

  /** Destroys the in-memory database and notifies every open handle. */
  async destroy(): Promise<void> {
    await this.send({ op: 'destroy' })
    this.onDestroy()
    for (const handle of [...this.entry.handles]) handle.markDestroyed()
  }
}

/**
 * Creates an in-memory {@link LocalDatabaseProvider} backed by the real
 * `@sqlite.org/sqlite-wasm` Node build and {@link serveSqlHost}.
 *
 * Data for a named database stays alive across `close()` + reopen on the same
 * provider instance (so tests can verify migrations and reload behavior) until
 * `destroy()` or `dispose()` is called.
 *
 * @returns In-memory provider ready for unit tests.
 */
export function createMemoryProvider(): MemoryLocalDatabaseProvider {
  const entries = new Map<string, MemoryDbEntry>()

  /** Returns the existing in-memory host for `key`, or spawns a fresh one. */
  async function ensureEntry(
    key: string,
    name: string,
    migrations: readonly LocalDbMigration[],
  ): Promise<{ entry: MemoryDbEntry; created: boolean }> {
    const existing = entries.get(key)
    if (existing && !existing.destroyed) {
      return { entry: existing, created: false }
    }

    const sqlite3 = await loadNodeSqlite3()
    const owner = new InProcessPeer()
    const followers = new Map<string, InProcessPeer>()
    const gone = new Map<string, () => void>()
    const scope: HostScope = {
      self: createPipe(owner),
      channel: (_init, clientId) => createPipe(followers.get(clientId)!),
      whenGone: (_init, clientId) =>
        new Promise((resolve) => {
          gone.set(clientId, resolve)
        }),
    }

    serveSqlHost(scope, async () => openInMemory(sqlite3))
    const init: InitMessage = {
      t: 'init',
      namespace: 'memory',
      name,
      owner: 'memory-owner',
      backend: 'memory',
      migrations: [...migrations],
      supersede: true,
    }
    const ready = owner.next('init')
    owner.deliver(init)
    const reply = await ready
    if (reply.t !== 'init' || !reply.ok) {
      throw reply.t === 'init' && !reply.ok
        ? fromWire(reply.error)
        : new LocalDbError('unavailable', 'Failed to initialize in-memory SQLite host.')
    }
    owner.deliver({ t: 'attempts', attempts: [{ backend: 'memory', ok: true, ms: 0 }] })

    const entry: MemoryDbEntry = {
      name,
      owner,
      followers,
      gone,
      handles: new Set(),
      destroyed: false,
      clientSeq: 0,
      schemaVersion: reply.info.schemaVersion,
      async attachFollower() {
        const clientId = `follower-${++entry.clientSeq}`
        const peer = new InProcessPeer()
        followers.set(clientId, peer)
        const attached = peer.next('attached')
        owner.deliver({ t: 'attach', client: clientId })
        await attached
        return { clientId, peer }
      },
      releaseFollower(clientId) {
        gone.get(clientId)?.()
        gone.delete(clientId)
        followers.delete(clientId)
      },
      async shutdown() {
        entry.destroyed = true
        const done = owner.next('shutdown')
        owner.deliver({ t: 'shutdown' })
        await done
      },
    }
    entries.set(key, entry)
    return { entry, created: true }
  }

  return {
    async open({ name, migrations }): Promise<LocalDatabase> {
      const key = storageKey(name)
      const list = migrations ?? []
      const { entry, created } = await ensureEntry(key, name, list)

      const onDestroy = (): void => {
        entry.destroyed = true
        entries.delete(key)
      }

      if (created) {
        const handle = new MemoryHandle(entry, entry.owner, 'owner', null, onDestroy)
        entry.handles.add(handle)
        return handle
      }

      // Attach a dedicated follower pipe so concurrent handles serialize cleanly
      // through the host and closing one handle never breaks another.
      const { clientId, peer } = await entry.attachFollower()
      const role: 'owner' | 'follower' = entry.handles.size === 0 ? 'owner' : 'follower'
      const handle = new MemoryHandle(entry, peer, role, clientId, onDestroy)
      entry.handles.add(handle)

      if (list.length > 0) {
        try {
          const result = await runMigrationsOnHandle(handle, list)
          entry.schemaVersion = result.to
        } catch (error) {
          await handle.close()
          throw error
        }
      }

      return handle
    },

    async destroy(name: string): Promise<void> {
      const key = storageKey(name)
      const entry = entries.get(key)
      if (!entry) return
      entries.delete(key)
      entry.destroyed = true
      await entry.owner.send({ op: 'destroy' }).catch((_error) => {
        // Database may already be shut down during teardown.
      })
      for (const handle of [...entry.handles]) handle.markDestroyed()
    },

    async estimate() {
      return { supported: false }
    },

    async requestPersistence() {
      return { supported: false, persisted: false }
    },

    async dispose(): Promise<void> {
      const active = [...entries.values()]
      entries.clear()
      for (const entry of active) {
        for (const handle of [...entry.handles]) await handle.close()
        await entry.shutdown().catch((_error) => {
          // Best-effort shutdown during test teardown.
        })
      }
    },
  }
}

/** Runs ordered migrations atomically against an already-open {@link LocalDatabase} handle. */
async function runMigrationsOnHandle(
  handle: LocalDatabase,
  migrations: readonly LocalDbMigration[],
): Promise<{ from: number; to: number; applied: number[] }> {
  let activeTx: SqlExecutor | null = null
  return runMigrations(
    {
      exec: (sql, params) => (activeTx ?? handle).exec(sql, params),
      execMany: (sql, sets) => (activeTx ?? handle).execMany(sql, sets),
      query: (sql, params) => (activeTx ?? handle).query(sql, params),
      atomically: (fn) =>
        handle.transaction(async (tx) => {
          activeTx = tx
          try {
            return await fn()
          } finally {
            activeTx = null
          }
        }),
    },
    migrations,
  )
}

/**
 * Creates a browser SQLite WebAssembly provider with test-only `simulate`
 * failure switches (`opfsBlocked`, `indexedDbBlocked`) so end-to-end tests can
 * exercise real backend fallbacks without exposing simulation flags in
 * production builds.
 *
 * @param options - Provider configuration including optional `simulate` flags.
 * @returns Configured {@link SqliteWasmDatabaseProvider}.
 */
export function createTestProvider(
  options: SqliteWasmTestProviderOptions = {},
): SqliteWasmDatabaseProvider {
  return createInternalProvider(options)
}
