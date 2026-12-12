/**
 * Provider-neutral types for an on-device binary blob store.
 *
 * Stores opaque byte values by key (for example attachment payloads too large
 * for database rows). Metadata such as file names, MIME types, and ownership
 * belong in application state or a local database.
 *
 * @module
 */

/** Storage backend backing a local blob store. */
export type LocalBlobBackend = 'opfs' | 'indexeddb' | 'native' | 'memory' | 'none'

/** Record of one backend attempted during capability detection. */
export interface LocalBlobAttempt {
  /** Backend attempted. */
  backend: LocalBlobBackend
  /** Whether the backend opened and passed its write/read-back check. */
  ok: boolean
  /** Elapsed attempt time in milliseconds. */
  ms: number
  /** Failure description (`name: message`), when `ok` is `false`. */
  error?: string
}

/** Runtime details of an open local blob store. */
export interface LocalBlobStoreInfo {
  /** Logical store name passed to `open()`. */
  name: string
  /** Active backend. */
  backend: LocalBlobBackend
  /** Whether stored blobs survive page/app restart. */
  persistent: boolean
  /** Every backend attempted in order, with the active backend last. */
  attempts: LocalBlobAttempt[]
}

/** Byte count and item count currently stored in a blob store. */
export interface LocalBlobUsage {
  /** Number of stored keys. */
  count: number
  /** Total stored size in bytes. */
  bytes: number
}

/**
 * Input sources accepted by {@link LocalBlobStore.put}.
 * Streams are consumed chunk by chunk with back-pressure and are never buffered
 * whole where the backend supports incremental writes.
 */
export type LocalBlobSource = Blob | ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array

/** Handle to an open on-device binary blob store. */
export interface LocalBlobStore {
  /** Logical name this store was opened with. */
  readonly name: string

  /**
   * Stores or replaces the bytes under `key`. Resolves once every byte is
   * durably written and verified; a failed or interrupted write leaves no
   * readable value under `key`.
   *
   * Keys must be non-empty strings up to 100 UTF-8 bytes.
   *
   * @param key - Opaque key (1–100 UTF-8 bytes).
   * @param data - Bytes to write.
   * @returns Verified byte length stored.
   */
  put(key: string, data: LocalBlobSource): Promise<{ size: number }>

  /**
   * Reads the stored value as a lazily backed `Blob` (usable with
   * `URL.createObjectURL` without buffering everything into memory), or `null`
   * when absent.
   *
   * @param key - Key to read.
   * @returns Lazily read `Blob` or `null`.
   */
  get(key: string): Promise<Blob | null>

  /**
   * Opens a `ReadableStream<Uint8Array>` for `key`, or returns `null` when absent.
   *
   * @param key - Key to stream.
   * @returns Readable byte stream or `null`.
   */
  stream(key: string): Promise<ReadableStream<Uint8Array> | null>

  /**
   * Checks whether a value exists under `key`.
   *
   * @param key - Key to check.
   * @returns `true` if present.
   */
  has(key: string): Promise<boolean>

  /**
   * Deletes the value under `key`.
   *
   * @param key - Key to delete.
   * @returns `true` if a value existed and was removed.
   */
  delete(key: string): Promise<boolean>

  /**
   * Computes total entry count and stored bytes for this store.
   *
   * @returns Current {@link LocalBlobUsage}.
   */
  usage(): Promise<LocalBlobUsage>

  /**
   * Returns active backend, persistence flag, and capability probe attempts.
   *
   * @returns Current {@link LocalBlobStoreInfo}.
   */
  info(): Promise<LocalBlobStoreInfo>

  /** Releases this handle without deleting stored blobs. */
  close(): Promise<void>

  /** Deletes all blobs in this store (including incomplete writes) and closes the handle. */
  destroy(): Promise<void>
}

/** Options accepted by {@link LocalBlobStoreProvider.open}. */
export interface OpenLocalBlobStoreOptions {
  /** Logical store name (e.g. the signed-in user id so accounts stay isolated). */
  name: string
}

/** Bond interface implemented by on-device binary blob store providers. */
export interface LocalBlobStoreProvider {
  /**
   * Opens a named blob store. Rejects with `LocalBlobError('unavailable', ...)`
   * when no durable backend can be opened (real providers never silently fall
   * back to in-memory storage).
   *
   * @param options - Logical store name.
   * @returns Open {@link LocalBlobStore} handle.
   */
  open(options: OpenLocalBlobStoreOptions): Promise<LocalBlobStore>

  /**
   * Deletes all stored blobs for `name` across every backend whether or not
   * the store is currently open.
   *
   * @param name - Logical store name to remove.
   */
  destroy(name: string): Promise<void>
}
