/**
 * Page-side database handle and multi-tab single-connection coordinator.
 *
 * One owning page acquires the database's Web Lock, spawns a dedicated worker,
 * and opens the SQLite connection. Every other tab on the same origin attaches
 * directly to the owner's worker over a private per-tab BroadcastChannel and
 * loads no SQLite WebAssembly at all.
 *
 * When `destroy()` completes, the owner broadcasts `{ t: 'destroyed' }` on the
 * shared control channel BEFORE releasing its Web Lock (with a brief yield) so
 * tabs queued on the owner lock mark themselves closed instead of re-creating
 * an empty database.
 *
 * @module
 */

import {
  type BackendAttempt,
  describeError,
  fromWire,
  type LocalDatabase,
  type LocalDatabaseEvent,
  type LocalDatabaseInfo,
  LocalDbError,
  type LocalDbMigration,
  type SqlExecutor,
  type SqlParams,
  type SqlRow,
  type SqlValue,
} from '@molecule/app-local-database'

import { type DatabaseNames, databaseNamesFor } from './names.js'
import type {
  ControlMessage,
  FromWorker,
  HostInfo,
  InitMessage,
  Op,
  QueryResult,
  Request,
  Result,
  RunResult,
  Simulate,
  ToWorker,
  WebDatabaseBackend,
} from './protocol.js'

/** Internal configuration for opening a browser database connection. */
export interface WebDatabaseConfig {
  /** Validated namespace prefix for directories, IndexedDB databases, locks, and channels. */
  namespace: string
  /** Ordered backends to attempt, best first. */
  backends: readonly WebDatabaseBackend[]
  /** Whether opening on OPFS deletes any leftover IndexedDB copy (default `true`). */
  supersede: boolean
  /** Test-only failure switches (populated only from `/testing`). */
  simulate?: Simulate
}

type WorkerKind = 'sqlite-wasm' | 'wa-sqlite'

const WORKER_FOR: Record<WebDatabaseBackend, WorkerKind> = {
  opfs: 'sqlite-wasm',
  memory: 'sqlite-wasm',
  indexeddb: 'wa-sqlite',
}

/** Literal `new Worker(new URL(...))` expressions allow Vite and Webpack to emit worker assets. */
function spawn(kind: WorkerKind): Worker {
  return kind === 'sqlite-wasm'
    ? new Worker(new URL('./sqlite-wasm.worker.js', import.meta.url), {
        type: 'module',
        name: 'molecule-sqlite-wasm',
      })
    : new Worker(new URL('./wa-sqlite.worker.js', import.meta.url), {
        type: 'module',
        name: 'molecule-wa-sqlite',
      })
}

interface Pending {
  request: Request
  sentTo: string | null
  resolve: (result: Result) => void
  reject: (error: LocalDbError) => void
}

const toObjects = <T extends object>(result: QueryResult): T[] =>
  result.rows.map((row) => {
    const out: SqlRow = {}
    result.columns.forEach((column, index) => {
      out[column] = row[index] ?? null
    })
    return out as T
  })

const canCoordinate = (): boolean =>
  typeof navigator !== 'undefined' &&
  'locks' in navigator &&
  typeof BroadcastChannel !== 'undefined'

/** Browser multi-tab connection handle implementing {@link LocalDatabase}. */
class Connection implements LocalDatabase {
  readonly name: string
  private readonly id = crypto.randomUUID()
  private readonly names: DatabaseNames
  private readonly control: BroadcastChannel | null
  private readonly channel: BroadcastChannel | null
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<(event: LocalDatabaseEvent) => void>()
  private role: 'owner' | 'follower' | null = null
  private ownerId: string | null = null
  private attached = false
  private worker: Worker | null = null
  private seq = 0
  private closed: LocalDbError | null = null
  private releaseOwner: (() => void) | null = null
  private releaseClient: (() => void) | null = null
  private opened!: { resolve: () => void; reject: (error: LocalDbError) => void }
  readonly ready: Promise<void>

  constructor(
    private readonly config: WebDatabaseConfig,
    name: string,
    private readonly migrations: readonly LocalDbMigration[],
  ) {
    this.name = name
    this.names = databaseNamesFor(config.namespace, name)
    this.ready = new Promise((resolve, reject) => {
      this.opened = { resolve, reject }
    })
    if (!canCoordinate()) {
      // Without Web Locks and BroadcastChannel, tabs cannot coordinate a single
      // persistent connection safely; offer memory only when permitted.
      this.control = null
      this.channel = null
      const allowed = this.config.backends.includes('memory')
        ? (['memory'] as const)
        : ([] as const)
      const skipped: BackendAttempt[] = this.config.backends
        .filter((backend) => backend !== 'memory')
        .map((backend) => ({
          backend,
          ok: false,
          ms: 0,
          error:
            'Web Locks or BroadcastChannel is missing: tabs could not share one persistent connection.',
        }))
      void this.own(allowed, skipped)
      return
    }
    this.control = new BroadcastChannel(this.names.control)
    this.channel = new BroadcastChannel(this.names.channel(this.id))
    this.control.onmessage = (event) => this.onControl(event.data as ControlMessage)
    this.channel.onmessage = (event) => this.onWorkerMessage(event.data as FromWorker, 'channel')
    // Client liveness lock: held until this handle closes or the page exits.
    void navigator.locks.request(
      this.names.clientLock(this.id),
      () => new Promise<void>((release) => (this.releaseClient = release)),
    )
    // Ownership lock: granted to one page at a time; queued tabs wait here.
    void navigator.locks.request(this.names.ownerLock, async () => {
      if (this.closed) return
      const held = new Promise<void>((release) => (this.releaseOwner = release))
      await this.own(this.config.backends, [])
      if (this.role === 'owner' && !this.closed) await held
    })
    this.control.postMessage({ t: 'who' } satisfies ControlMessage)
  }

  /** Emits a lifecycle event to all registered subscribers. */
  private emit(event: LocalDatabaseEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  /** Rejects every pending request that was already sent to a departed owner. */
  private failSentTo(owner: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.sentTo !== owner) continue
      this.pending.delete(id)
      entry.reject(
        new LocalDbError(
          'owner-changed',
          'The tab holding the local database went away while this statement was in flight.',
        ),
      )
    }
  }

  /** Handles owner-discovery, join, and destroy coordination messages on the control channel. */
  private onControl(message: ControlMessage): void {
    if (this.closed) return
    if (message.t === 'destroyed') {
      // Sent by the destroying owner BEFORE releasing `ownerLock` so waiting tabs
      // mark themselves closed and never spin up a fresh empty database.
      this.destroyed(false)
    } else if (message.t === 'who') {
      if (this.role === 'owner') {
        this.control?.postMessage({ t: 'owner', id: this.id } satisfies ControlMessage)
      }
    } else if (message.t === 'join') {
      if (this.role === 'owner' && message.to === this.id) {
        this.toWorker({ t: 'attach', client: message.client })
      }
    } else if (message.id !== this.ownerId && this.role !== 'owner') {
      const previous = this.ownerId
      this.ownerId = message.id
      this.attached = false
      if (previous !== null) this.failSentTo(previous)
      this.control?.postMessage({
        t: 'join',
        to: message.id,
        client: this.id,
      } satisfies ControlMessage)
    }
  }

  /** Posts a message to this tab's owned dedicated worker. */
  private toWorker(message: ToWorker): void {
    this.worker?.postMessage(message)
  }

  /** Handles responses and lifecycle notifications from either the owned worker or a follower channel. */
  private onWorkerMessage(message: FromWorker, from: 'worker' | 'channel'): void {
    if (message.t === 'res') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.ok) entry.resolve(message.result)
      else entry.reject(fromWire(message.error))
    } else if (message.t === 'attached') {
      if (from !== 'channel' || message.owner !== this.ownerId || this.role === 'owner') return
      const first = this.role === null
      this.attached = true
      this.role = 'follower'
      this.opened.resolve()
      if (!first) this.emit({ type: 'owner-changed', role: 'follower' })
      this.flush()
    } else if (message.t === 'destroyed') {
      this.destroyed(this.role === 'owner')
    }
  }

  /** Marks the connection destroyed, notifies control peers when owning, and tears down resources. */
  private destroyed(broadcastOnControl: boolean): void {
    if (this.closed) return
    if (broadcastOnControl) {
      try {
        this.control?.postMessage({ t: 'destroyed', owner: this.id } satisfies ControlMessage)
      } catch (_error) {
        // Channel may already be closed during teardown.
      }
    }
    this.teardown(
      new LocalDbError('closed', 'The local database was destroyed.'),
      false,
      broadcastOnControl,
    )
    this.emit({ type: 'destroyed' })
  }

  /** Probes candidate backends in order until one opens, migrates, and passes write verification. */
  private async own(
    backends: readonly WebDatabaseBackend[],
    attempts: BackendAttempt[],
  ): Promise<void> {
    const previous = this.ownerId
    for (const backend of backends) {
      if (this.closed) return
      const started = performance.now()
      const worker = spawn(WORKER_FOR[backend])
      try {
        await this.init(worker, backend)
        if (this.closed) {
          worker.terminate()
          return
        }
        attempts.push({ backend, ok: true, ms: Math.round(performance.now() - started) })
        this.worker = worker
        worker.onmessage = (event) => this.onWorkerMessage(event.data as FromWorker, 'worker')
        worker.onerror = () =>
          this.teardown(new LocalDbError('unavailable', 'The local database worker crashed.'), true)
        this.toWorker({ t: 'attempts', attempts })
        if (previous !== null && previous !== this.id) this.failSentTo(previous)
        const first = this.role === null
        this.role = 'owner'
        this.ownerId = this.id
        this.attached = true
        this.control?.postMessage({ t: 'owner', id: this.id } satisfies ControlMessage)
        this.opened.resolve()
        if (!first) this.emit({ type: 'owner-changed', role: 'owner' })
        this.flush()
        return
      } catch (error) {
        worker.terminate()
        attempts.push({
          backend,
          ok: false,
          ms: Math.round(performance.now() - started),
          error: describeError(error),
        })
      }
    }
    const tried = attempts
      .map((attempt) => `${attempt.backend}: ${attempt.error ?? 'failed'}`)
      .join('; ')
    this.teardown(
      new LocalDbError(
        'unavailable',
        `No local database backend could be opened (${tried || 'none allowed'}).`,
      ),
      true,
    )
  }

  /** Sends the initial handshake to a freshly spawned worker and awaits its reply. */
  private init(worker: Worker, backend: WebDatabaseBackend): Promise<HostInfo> {
    return new Promise((resolve, reject) => {
      worker.onmessage = (event) => {
        const message = event.data as FromWorker
        if (message.t !== 'init') return
        if (message.ok) resolve(message.info)
        else reject(fromWire(message.error))
      }
      worker.onerror = (event) =>
        reject(
          new LocalDbError(
            'unavailable',
            `The database worker failed to start: ${event.message || 'load error'}`,
          ),
        )
      const message: InitMessage = {
        t: 'init',
        namespace: this.config.namespace,
        name: this.name,
        owner: this.id,
        backend,
        migrations: [...this.migrations],
        supersede: this.config.supersede,
        ...(this.config.simulate ? { simulate: this.config.simulate } : {}),
      }
      worker.postMessage(message)
    })
  }

  /** Dispatches all queued unsent requests once attached to an active owner. */
  private flush(): void {
    if (!this.attached || this.ownerId === null) return
    for (const entry of this.pending.values()) {
      if (entry.sentTo !== null) continue
      entry.sentTo = this.ownerId
      if (this.role === 'owner') this.toWorker(entry.request)
      else this.channel?.postMessage(entry.request)
    }
  }

  /** Enqueues an RPC operation and resolves with the worker's response. */
  private send<T extends Result>(op: Op): Promise<T> {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, {
        request: { t: 'req', id, ...op },
        sentTo: null,
        resolve: resolve as (result: Result) => void,
        reject,
      })
      this.flush()
    })
  }

  /** Releases worker, locks, and channels, optionally closing the database cleanly first. */
  private teardown(reason: LocalDbError, shutdown: boolean, deferOwnerRelease = false): void {
    if (this.closed) return
    this.closed = reason
    this.opened.reject(reason)
    for (const entry of this.pending.values()) entry.reject(reason)
    this.pending.clear()
    const worker = this.worker
    this.worker = null
    const release = (): void => {
      worker?.terminate()
      if (deferOwnerRelease && this.releaseOwner) {
        const unlock = this.releaseOwner
        this.releaseOwner = null
        // Allow queued tabs to process the `{ t: 'destroyed' }` BroadcastChannel
        // message before the browser hands them `ownerLock`.
        setTimeout(() => {
          unlock()
          this.releaseClient?.()
        }, 25)
      } else {
        this.releaseOwner?.()
        this.releaseClient?.()
      }
    }
    if (worker && shutdown) {
      const timer = setTimeout(release, 3000)
      worker.onmessage = (event) => {
        if ((event.data as FromWorker).t !== 'shutdown') return
        clearTimeout(timer)
        release()
      }
      worker.postMessage({ t: 'shutdown' } satisfies ToWorker)
    } else {
      release()
    }
    this.control?.close()
    this.channel?.close()
  }

  /** Returns a {@link SqlExecutor} scoped either to the top-level queue or an active transaction id. */
  private executor(tx?: number): SqlExecutor {
    const scope = tx === undefined ? {} : { tx }
    return {
      exec: (sql: string, params?: SqlParams) =>
        this.send<RunResult>({
          op: 'exec',
          sql,
          ...(params === undefined ? {} : { params }),
          ...scope,
        }),
      execMany: (sql: string, sets: readonly (readonly SqlValue[])[]) =>
        this.send<RunResult>({ op: 'execMany', sql, sets, ...scope }),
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
        // Transaction may already be rolled back if owner changed or commit failed.
      })
      throw error
    }
    await this.send({ op: 'commit', tx })
    return value
  }

  /** Returns runtime metadata including active backend, engine version, and tab role. */
  async info(): Promise<LocalDatabaseInfo> {
    const info = await this.send<HostInfo>({ op: 'info' })
    return { ...info, role: this.role === 'owner' ? 'owner' : 'follower' }
  }

  /** Subscribes to `owner-changed` and `destroyed` lifecycle events. */
  subscribe(listener: (event: LocalDatabaseEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Closes this handle cleanly without deleting stored data. */
  async close(): Promise<void> {
    this.teardown(new LocalDbError('closed', 'The local database handle is closed.'), true)
  }

  /** Destroys the database, broadcasts closure to all tabs, and emits `destroyed`. */
  async destroy(): Promise<void> {
    await this.send({ op: 'destroy' })
    this.destroyed(this.role === 'owner')
  }
}

/**
 * Opens or joins a browser SQLite database connection for `(config, name)`.
 *
 * @param config - Validated provider configuration.
 * @param name - Logical database name.
 * @param migrations - Ordered migrations applied before resolving (empty list leaves schema untouched).
 * @returns Open {@link LocalDatabase} handle.
 */
export async function openWebDatabase(
  config: WebDatabaseConfig,
  name: string,
  migrations: readonly LocalDbMigration[],
): Promise<LocalDatabase> {
  // Validate name eagerly before spawning any worker or lock.
  databaseNamesFor(config.namespace, name)
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') {
    throw new LocalDbError('unavailable', 'This browser has no Web Workers or no WebAssembly.')
  }
  const connection = new Connection(config, name, migrations)
  await connection.ready
  return connection
}
