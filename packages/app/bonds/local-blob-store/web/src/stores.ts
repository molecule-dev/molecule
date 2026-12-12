/**
 * OPFS and IndexedDB storage backends executed inside the dedicated blob worker.
 *
 * - OPFS writes chunks sequentially to `<name>.<random>.part` via a
 *   `FileSystemSyncAccessHandle`, verifying every write count and final size
 *   (guarding against Chromium returning an unsigned error integer instead of
 *   throwing when quota is hit), then atomically renames via `move()` or
 *   falls back to a verified copy when `move()` is unavailable.
 * - IndexedDB stores one `Blob` per key in a `blobs` store and tracks byte
 *   lengths separately in a `sizes` store so `usage()` never reads blob payloads.
 *
 * @module
 */

import { LocalBlobError, type LocalBlobUsage } from '@molecule/app-local-blob-store'

import { deleteIndexedDb, idbDone, idbRequest, openIndexedDb } from './idb.js'
import { blobPath, type BlobStoreNames } from './names.js'
import {
  opfsDirectory,
  opfsRemoveTree,
  type SyncAccessHandle,
  type SyncCapableFile,
} from './opfs.js'

/** Incremental writer for one blob key; `abort()` guarantees no partial value stays visible. */
export interface BlobWriter {
  write(chunk: Uint8Array): Promise<void>
  end(): Promise<{ size: number }>
  abort(): Promise<void>
}

/** Unified internal backend contract implemented by OPFS and IndexedDB stores. */
export interface BlobBackend {
  writer(key: string): Promise<BlobWriter>
  get(key: string): Promise<Blob | null>
  has(key: string): Promise<boolean>
  delete(key: string): Promise<boolean>
  usage(): Promise<LocalBlobUsage>
  destroy(): Promise<void>
}

const outOfSpace = (): DOMException =>
  new DOMException(
    'The file system stored fewer bytes than it was given: out of space.',
    'QuotaExceededError',
  )

/**
 * Writes every byte of `chunk` at offset `at`, validating each `write()` return
 * value against Chromium's quota-hit short/unsigned-error return quirk.
 *
 * @param access - Open synchronous access handle.
 * @param chunk - Bytes to append.
 * @param at - Starting byte offset.
 * @returns Verified byte length written.
 */
export function writeAllVerified(access: SyncAccessHandle, chunk: Uint8Array, at: number): number {
  let offset = 0
  while (offset < chunk.byteLength) {
    const written = access.write(chunk.subarray(offset), { at: at + offset })
    if (!Number.isInteger(written) || written <= 0 || written > chunk.byteLength - offset) {
      throw outOfSpace()
    }
    offset += written
  }
  return chunk.byteLength
}

const notFound = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'NotFoundError'

const PART = '.part'

/** Options for opening the OPFS blob backend (injectable for unit tests). */
export interface OpenOpfsBlobsOptions {
  /** Inject an OPFS root directory directly (for unit tests). */
  rootDirectory?: FileSystemDirectoryHandle
  /** Force copy-fallback even when `move()` exists (for testing Safari <26 path). */
  disableMove?: boolean
}

/**
 * Opens and probes the OPFS blob backend inside a dedicated worker.
 *
 * @param names - Derived store names.
 * @param options - Optional test hooks.
 * @returns Active {@link BlobBackend}.
 */
export async function openOpfsBlobs(
  names: BlobStoreNames,
  options: OpenOpfsBlobsOptions = {},
): Promise<BlobBackend> {
  const root = options.rootDirectory ?? (await opfsDirectory(names.opfsBlobDir, true))
  if (!root) throw new LocalBlobError('unavailable', 'The blob directory could not be created.')

  // Real write + read-back proof: feature sniffing alone misses private-mode blocks.
  const probe = (await root.getFileHandle('.probe', { create: true })) as SyncCapableFile
  if (typeof probe.createSyncAccessHandle !== 'function') {
    throw new DOMException('No synchronous file access in this context.', 'NotSupportedError')
  }
  const handle = await probe.createSyncAccessHandle()
  try {
    handle.truncate(0)
    writeAllVerified(handle, new Uint8Array([1, 2, 3]), 0)
    handle.flush()
    if (handle.getSize() !== 3) {
      throw new LocalBlobError('unavailable', 'The OPFS write probe read back the wrong size.')
    }
  } finally {
    handle.close()
  }
  await root.removeEntry('.probe')

  const locate = async (
    key: string,
    create: boolean,
  ): Promise<{ directory: FileSystemDirectoryHandle; file: string } | null> => {
    const { shard, file } = blobPath(key)
    try {
      return { directory: await root.getDirectoryHandle(shard, { create }), file }
    } catch (error) {
      if (notFound(error)) return null
      throw error
    }
  }

  const find = async (key: string): Promise<FileSystemFileHandle | null> => {
    const at = await locate(key, false)
    if (!at) return null
    try {
      return await at.directory.getFileHandle(at.file)
    } catch (error) {
      if (notFound(error)) return null
      throw error
    }
  }

  return {
    async writer(key) {
      const at = await locate(key, true)
      if (!at) throw new LocalBlobError('unavailable', 'The blob directory could not be created.')
      const part = `${at.file}.${crypto.randomUUID().slice(0, 8)}${PART}`
      const target = (await at.directory.getFileHandle(part, { create: true })) as SyncCapableFile
      const access = await target.createSyncAccessHandle?.()
      if (!access) {
        throw new LocalBlobError('unavailable', 'No synchronous file access in this context.')
      }
      let size = 0
      let open = true
      const discard = async (): Promise<void> => {
        if (open) {
          open = false
          access.close()
        }
        await at.directory.removeEntry(part).catch((_error) => {
          // Part file may already have been removed or never created.
        })
      }
      try {
        access.truncate(0)
      } catch (error) {
        await discard()
        throw error
      }
      return {
        async write(chunk) {
          try {
            size += writeAllVerified(access, chunk, size)
          } catch (error) {
            await discard()
            throw error
          }
        },
        async end() {
          try {
            access.flush()
            if (access.getSize() !== size) throw outOfSpace()
            open = false
            access.close()

            if (!options.disableMove && typeof target.move === 'function') {
              await at.directory.removeEntry(at.file).catch((_error) => {
                // Target key may not exist yet before the atomic move.
              })
              await target.move(at.file)
            } else {
              const final = (await at.directory.getFileHandle(at.file, {
                create: true,
              })) as SyncCapableFile
              const out = await final.createSyncAccessHandle?.()
              if (!out) {
                throw new LocalBlobError(
                  'unavailable',
                  'No synchronous file access in this context.',
                )
              }
              try {
                out.truncate(0)
                const reader = (await target.getFile()).stream().getReader()
                let copied = 0
                for (;;) {
                  const { done, value } = await reader.read()
                  if (done) break
                  copied += writeAllVerified(out, value, copied)
                }
                out.flush()
                if (out.getSize() !== size || copied !== size) throw outOfSpace()
              } catch (copyError) {
                out.close()
                await at.directory.removeEntry(at.file).catch((_error) => {
                  // Best-effort removal of incomplete destination file.
                })
                throw copyError
              }
              out.close()
              await at.directory.removeEntry(part).catch((_error) => {
                // Best-effort removal of staging part file after verified copy.
              })
            }
            return { size }
          } catch (error) {
            await discard()
            throw error
          }
        },
        abort: discard,
      }
    },
    async get(key) {
      const file = await find(key)
      return file ? file.getFile() : null
    },
    async has(key) {
      return (await find(key)) !== null
    },
    async delete(key) {
      const at = await locate(key, false)
      if (!at) return false
      try {
        await at.directory.removeEntry(at.file)
        return true
      } catch (error) {
        if (notFound(error)) return false
        throw error
      }
    },
    async usage() {
      let count = 0
      let bytes = 0
      const shards = root as FileSystemDirectoryHandle & {
        values(): AsyncIterable<FileSystemHandle>
      }
      for await (const shard of shards.values()) {
        if (shard.kind !== 'directory') continue
        const files = shard as FileSystemDirectoryHandle & {
          values(): AsyncIterable<FileSystemHandle>
        }
        for await (const entry of files.values()) {
          if (entry.kind !== 'file' || entry.name.endsWith(PART)) continue
          count += 1
          bytes += (await (entry as FileSystemFileHandle).getFile()).size
        }
      }
      return { count, bytes }
    },
    destroy: async () => {
      if (options.rootDirectory) return
      await opfsRemoveTree(names.opfsBlobDir)
      await deleteIndexedDb(names.idbBlobs).catch((_error) => {
        // Best-effort cleanup of any fallback database during handle destroy.
      })
      await opfsDirectory(names.opfsRoot, false)
        .then((parent) => parent?.removeEntry(names.key))
        .catch((_error) => {
          // Account directory stays intact if sibling stores (e.g. sqlite/) still exist.
        })
    },
  }
}

const BLOBS = 'blobs'
const SIZES = 'sizes'

/**
 * Opens and probes the IndexedDB blob backend.
 *
 * @param names - Derived store names.
 * @returns Active {@link BlobBackend}.
 */
export async function openIndexedDbBlobs(names: BlobStoreNames): Promise<BlobBackend> {
  const db = await openIndexedDb(names.idbBlobs, 1, (upgrading) => {
    upgrading.createObjectStore(BLOBS)
    upgrading.createObjectStore(SIZES)
  })
  db.onversionchange = () => db.close()

  const put = async (key: string, blob: Blob): Promise<void> => {
    const tx = db.transaction([BLOBS, SIZES], 'readwrite')
    tx.objectStore(BLOBS).put(blob, key)
    tx.objectStore(SIZES).put(blob.size, key)
    await idbDone(tx)
  }

  // Real write + delete proof (some private modes allow open() but reject Blob puts).
  await put('.probe', new Blob([new Uint8Array([1, 2, 3])]))
  const probeTx = db.transaction([BLOBS, SIZES], 'readwrite')
  probeTx.objectStore(BLOBS).delete('.probe')
  probeTx.objectStore(SIZES).delete('.probe')
  await idbDone(probeTx)

  return {
    async writer(key) {
      blobPath(key)
      let parts: Uint8Array<ArrayBuffer>[] = []
      return {
        async write(chunk) {
          parts.push(chunk.slice())
        },
        async end() {
          const blob = new Blob(parts)
          parts = []
          await put(key, blob)
          return { size: blob.size }
        },
        async abort() {
          parts = []
        },
      }
    },
    async get(key) {
      blobPath(key)
      const value: unknown = await idbRequest(db.transaction(BLOBS).objectStore(BLOBS).get(key))
      return value instanceof Blob ? value : null
    },
    async has(key) {
      blobPath(key)
      return (await idbRequest(db.transaction(SIZES).objectStore(SIZES).count(key))) > 0
    },
    async delete(key) {
      blobPath(key)
      const tx = db.transaction([BLOBS, SIZES], 'readwrite')
      const had = idbRequest(tx.objectStore(SIZES).count(key))
      tx.objectStore(BLOBS).delete(key)
      tx.objectStore(SIZES).delete(key)
      await idbDone(tx)
      return (await had) > 0
    },
    async usage() {
      const sizes = (await idbRequest(
        db.transaction(SIZES).objectStore(SIZES).getAll(),
      )) as number[]
      return { count: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0) }
    },
    async destroy() {
      db.close()
      await deleteIndexedDb(names.idbBlobs)
    },
  }
}
