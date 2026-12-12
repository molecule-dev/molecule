/**
 * Worker-side SQLite host: owns the single database connection and serves
 * statements from both its owning page and attached follower pages.
 *
 * - Statements execute strictly one at a time in FIFO order.
 * - An active transaction holds the queue from `BEGIN IMMEDIATE` until
 *   `COMMIT` or `ROLLBACK`; only statements tagged with its transaction id run
 *   meanwhile, while all other callers wait.
 * - When a follower page dies mid-transaction (`whenGone` resolves), its open
 *   transaction is rolled back immediately so the queue is never wedged.
 *
 * Free of browser globals so the exact same host runs in Node tests and under
 * `@molecule/app-local-database-sqlite-wasm/testing`.
 *
 * @module
 */

import {
  LocalDbError,
  type MigrationTarget,
  runMigrations,
  type SqlRow,
  type SqlValue,
  toLocalDbError,
  toWire,
} from '@molecule/app-local-database'

import type { SqlEngine } from './engine.js'
import type {
  FromWorker,
  HostInfo,
  InitMessage,
  QueryResult,
  Request,
  Result,
  ToWorker,
} from './protocol.js'

/** Bidirectional message pipe (the worker port or a follower BroadcastChannel). */
export interface Pipe {
  post(message: FromWorker): void
  listen(handler: (message: ToWorker) => void): void
  close(): void
}

/** Host runtime hooks (implemented by `workerScope()` in browsers and in-process pipes in tests). */
export interface HostScope {
  /** Pipe to the page that spawned this host. */
  self: Pipe
  /** Opens a dedicated pipe to a follower page. */
  channel(init: InitMessage, clientId: string): Pipe
  /** Resolves when the follower page closes or dies (its client liveness lock becomes free). */
  whenGone(init: InitMessage, clientId: string): Promise<void>
}

/** Factory that opens the underlying {@link SqlEngine} for an {@link InitMessage}. */
export type EngineOpener = (init: InitMessage) => Promise<SqlEngine>

const toRows = (result: QueryResult): SqlRow[] =>
  result.rows.map((row) => {
    const out: SqlRow = {}
    result.columns.forEach((column, index) => {
      out[column] = row[index] ?? null
    })
    return out
  })

/** Adapts {@link SqlEngine} to {@link MigrationTarget} during startup before requests are served. */
function migrationTarget(engine: SqlEngine): MigrationTarget {
  return {
    exec: (sql, params) => engine.exec(sql, params),
    execMany: (sql, sets) => engine.execMany(sql, sets),
    query: async <T extends object>(sql: string, params?: Parameters<SqlEngine['query']>[1]) =>
      toRows(await engine.query(sql, params)) as T[],
    atomically: async (fn) => {
      await engine.exec('BEGIN IMMEDIATE')
      try {
        const value = await fn()
        await engine.exec('COMMIT')
        return value
      } catch (error) {
        await engine.exec('ROLLBACK').catch((_rollbackError) => {
          // Original migration failure takes precedence over rollback cleanup failure.
        })
        throw error
      }
    },
  }
}

interface ActiveTx {
  id: number
  peer: string
  chain: Promise<unknown>
  end: () => void
}

/**
 * Starts serving database requests on `scope` using `open` to instantiate the
 * SQLite engine on `init`.
 *
 * @param scope - Message pipes and follower liveness hooks.
 * @param open - Factory returning the {@link SqlEngine} for an init request.
 */
export function serveSqlHost(scope: HostScope, open: EngineOpener): void {
  let init: InitMessage | null = null
  let engine: SqlEngine | null = null
  let info: HostInfo | null = null
  let queue: Promise<unknown> = Promise.resolve()
  let active: ActiveTx | null = null
  // Randomize starting tx id so ids from a previous owner never collide with a new owner.
  let txSeq = Math.floor(Math.random() * 2 ** 30)
  const peers = new Map<string, Pipe>()

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch((_error) => {
      // Keep the serialized queue chain resolved after individual request errors.
    })
    return run
  }

  const need = (): SqlEngine => {
    if (!engine) throw new LocalDbError('closed', 'The local database is closed.')
    return engine
  }

  const first = async (db: SqlEngine, sql: string): Promise<SqlValue> =>
    (await db.query(sql)).rows[0]?.[0] ?? null

  /** Opens the database, runs migrations, verifies a write/read-back, and detects FTS5. */
  async function start(message: InitMessage): Promise<HostInfo> {
    const db = await open(message)
    try {
      const { to } = await runMigrations(migrationTarget(db), message.migrations)
      // Real write + read-back verification: feature sniffing alone misses private-mode blocks.
      await db.exec(
        'CREATE TABLE IF NOT EXISTS _localdb_probe (id INTEGER PRIMARY KEY CHECK (id = 1), opened_at INTEGER NOT NULL)',
      )
      await db.exec(
        'INSERT INTO _localdb_probe (id, opened_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET opened_at = excluded.opened_at',
        [Date.now()],
      )
      if ((await first(db, 'SELECT count(*) FROM _localdb_probe')) !== 1) {
        throw new LocalDbError('unavailable', 'The storage write test read back nothing.')
      }
      const fts5 = (await first(db, "SELECT sqlite_compileoption_used('ENABLE_FTS5')")) === 1
      engine = db
      init = message
      return {
        name: message.name,
        backend: db.backend,
        persistent: db.persistent,
        engine: db.label,
        fts5,
        schemaVersion: to,
        attempts: [],
        ...(db.supersededBackends?.length
          ? { supersededBackends: [...db.supersededBackends] }
          : {}),
      }
    } catch (error) {
      await db.close().catch((_closeError) => {
        // Original startup error takes precedence over cleanup close failure.
      })
      throw error
    }
  }

  const inTx = (peer: string, tx: number): ActiveTx => {
    if (!active || active.id !== tx || active.peer !== peer) {
      throw new LocalDbError(
        'invalid',
        'The transaction has ended (committed, rolled back, or its statement failed to reach the database).',
      )
    }
    return active
  }

  /** Commits or rolls back the active transaction and releases the host queue. */
  async function finish(tx: ActiveTx, sql: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    const step = tx.chain.then(async () => {
      try {
        await need().exec(sql)
      } catch (error) {
        if (sql === 'COMMIT') {
          await engine?.exec('ROLLBACK').catch((_rollbackError) => {
            // Original commit failure takes precedence over rollback cleanup failure.
          })
        }
        throw error
      } finally {
        if (active === tx) active = null
        tx.end()
      }
    })
    tx.chain = step.catch((_error) => {
      // Keep the transaction chain settled for any subsequent teardown step.
    })
    await step
  }

  /** Dispatches a single RPC request from the owning page or a follower page. */
  async function handle(peer: string, request: Request): Promise<Result> {
    switch (request.op) {
      case 'exec':
      case 'execMany':
      case 'query': {
        const run = async (atomic: boolean): Promise<Result> => {
          const db = need()
          if (request.op === 'query') return db.query(request.sql, request.params)
          if (request.op === 'exec') return db.exec(request.sql, request.params)
          if (!atomic) return db.execMany(request.sql, request.sets)
          await db.exec('BEGIN IMMEDIATE')
          try {
            const result = await db.execMany(request.sql, request.sets)
            await db.exec('COMMIT')
            return result
          } catch (error) {
            await db.exec('ROLLBACK').catch((_rollbackError) => {
              // Original execMany failure takes precedence over rollback cleanup failure.
            })
            throw error
          }
        }
        if (request.tx === undefined) return exclusive(() => run(true))
        const tx = inTx(peer, request.tx)
        const step = tx.chain.then(() => run(false))
        tx.chain = step.catch((_error) => {
          // Keep the transaction chain settled so later statements or rollback still run.
        })
        return step
      }
      case 'begin':
        return new Promise<Result>((resolve, reject) => {
          void exclusive(async () => {
            try {
              await need().exec('BEGIN IMMEDIATE')
            } catch (error) {
              reject(toLocalDbError(error))
              return
            }
            if (peer !== 'self' && !peers.has(peer)) {
              await engine?.exec('ROLLBACK').catch((_rollbackError) => {
                // Best-effort rollback when the requesting follower already exited.
              })
              reject(new LocalDbError('closed', 'The page that asked for the transaction is gone.'))
              return
            }
            await new Promise<void>((end) => {
              active = { id: ++txSeq, peer, chain: Promise.resolve(), end }
              resolve({ tx: active.id })
            })
          })
        })
      case 'commit':
        await finish(inTx(peer, request.tx), 'COMMIT')
        return null
      case 'rollback':
        await finish(inTx(peer, request.tx), 'ROLLBACK')
        return null
      case 'info':
        if (!info) throw new LocalDbError('closed', 'The local database is closed.')
        return info
      case 'destroy':
        return exclusive(async () => {
          const db = need()
          engine = null
          info = null
          await db.destroy()
          return null
        })
    }
  }

  const serve = (peer: string, pipe: Pipe, request: Request): void => {
    handle(peer, request).then(
      (result) => {
        pipe.post({ t: 'res', id: request.id, ok: true, result })
        // Notify all peers AFTER the caller's response so `destroy()` resolves cleanly before handles close.
        if (request.op === 'destroy') {
          for (const other of [scope.self, ...peers.values()]) {
            other.post({ t: 'destroyed' })
          }
        }
      },
      (error: unknown) => pipe.post({ t: 'res', id: request.id, ok: false, error: toWire(error) }),
    )
  }

  /** Attaches a follower page's private channel and watches its client liveness lock. */
  function attach(clientId: string): void {
    if (!init || peers.has(clientId)) {
      peers.get(clientId)?.post({ t: 'attached', owner: init?.owner ?? '' })
      return
    }
    const pipe = scope.channel(init, clientId)
    peers.set(clientId, pipe)
    pipe.listen((message) => {
      if (message.t === 'req') serve(clientId, pipe, message)
    })
    pipe.post({ t: 'attached', owner: init.owner })
    void scope.whenGone(init, clientId).then(() => {
      peers.delete(clientId)
      pipe.close()
      if (active?.peer === clientId) {
        void finish(active, 'ROLLBACK').catch((_rollbackError) => {
          // Best-effort rollback for a follower whose liveness lock was released.
        })
      }
    })
  }

  scope.self.listen((message) => {
    switch (message.t) {
      case 'init':
        start(message).then(
          (ready) => {
            info = ready
            scope.self.post({ t: 'init', ok: true, info: ready })
          },
          (error: unknown) => scope.self.post({ t: 'init', ok: false, error: toWire(error) }),
        )
        break
      case 'req':
        serve('self', scope.self, message)
        break
      case 'attach':
        attach(message.client)
        break
      case 'attempts':
        if (info) info = { ...info, attempts: message.attempts }
        break
      case 'shutdown':
        if (active) {
          void finish(active, 'ROLLBACK').catch((_rollbackError) => {
            // Best-effort rollback before closing the database on shutdown.
          })
        }
        void exclusive(async () => {
          const db = engine
          engine = null
          info = null
          await db?.close().catch((_closeError) => {
            // Best-effort close during worker shutdown.
          })
          scope.self.post({ t: 'shutdown' })
        })
        break
    }
  })
}
