/**
 * Testing entry point (`@molecule/app-local-blob-store-web/testing`).
 *
 * Exports an in-memory `createMemoryProvider()` that runs under Node in Vitest
 * with no browser APIs or workers, plus `createTestProvider()` exposing
 * backend failure-simulation switches kept out of the production entry.
 *
 * @module
 */

import {
  LocalBlobError,
  type LocalBlobSource,
  type LocalBlobStore,
  type LocalBlobStoreProvider,
} from '@molecule/app-local-blob-store'

import { blobPath, storageKey } from './names.js'
import type { BlobSimulate } from './protocol.js'
import { buildWebBlobStoreProvider, type WebBlobStoreProviderOptions } from './provider.js'

export type { BlobSimulate } from './protocol.js'

/** Options for {@link createTestProvider}. */
export interface WebBlobTestProviderOptions extends WebBlobStoreProviderOptions {
  /** Failure simulation switches for browser end-to-end fallback tests. */
  simulate?: BlobSimulate
}

/**
 * Creates a web provider with test-only failure simulation switches enabled.
 *
 * @param options - Provider options plus optional `simulate` flags.
 * @returns A {@link LocalBlobStoreProvider}.
 */
export function createTestProvider(
  options: WebBlobTestProviderOptions = {},
): LocalBlobStoreProvider {
  return buildWebBlobStoreProvider(options, options.simulate)
}

/** Collects any supported {@link LocalBlobSource} into an in-memory `Blob`. */
async function sourceToBlob(source: LocalBlobSource): Promise<Blob> {
  if (source instanceof Blob) return source
  if (source instanceof ReadableStream) {
    const reader = source.getReader()
    const chunks: Uint8Array<ArrayBuffer>[] = []
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value.slice())
      }
    } catch (error) {
      await reader.cancel().catch((_cancelError) => {
        // Original stream error takes precedence over reader cancel failure.
      })
      throw error
    }
    return new Blob(chunks)
  }
  return new Blob([source as BlobPart])
}

/**
 * Creates an in-memory {@link LocalBlobStoreProvider} backed by a `Map<string, Blob>`
 * for fast Node unit tests. Honors key validation, atomic stream writes,
 * close/destroy semantics, and `usage()`.
 *
 * @returns In-memory {@link LocalBlobStoreProvider}.
 */
export function createMemoryProvider(): LocalBlobStoreProvider {
  const stores = new Map<string, Map<string, Blob>>()
  const activeHandles = new Map<string, Set<() => void>>()

  const getMap = (key: string): Map<string, Blob> => {
    let map = stores.get(key)
    if (!map) {
      map = new Map()
      stores.set(key, map)
    }
    return map
  }

  const destroyByKey = (storeKey: string): void => {
    stores.delete(storeKey)
    const handles = activeHandles.get(storeKey)
    if (handles) {
      for (const close of handles) close()
      handles.clear()
      activeHandles.delete(storeKey)
    }
  }

  return {
    async open({ name }): Promise<LocalBlobStore> {
      const storeKey = storageKey(name)
      const map = getMap(storeKey)
      let closed = false
      const markClosed = (): void => {
        closed = true
      }
      let set = activeHandles.get(storeKey)
      if (!set) {
        set = new Set()
        activeHandles.set(storeKey, set)
      }
      set.add(markClosed)

      const ensureOpen = (): void => {
        if (closed) throw new LocalBlobError('closed', 'The blob store is closed.')
      }

      return {
        name,
        async put(key, data) {
          ensureOpen()
          blobPath(key)
          const blob = await sourceToBlob(data)
          ensureOpen()
          map.set(key, blob)
          return { size: blob.size }
        },
        async get(key) {
          ensureOpen()
          blobPath(key)
          return map.get(key) ?? null
        },
        async stream(key) {
          ensureOpen()
          blobPath(key)
          return map.get(key)?.stream() ?? null
        },
        async has(key) {
          ensureOpen()
          blobPath(key)
          return map.has(key)
        },
        async delete(key) {
          ensureOpen()
          blobPath(key)
          return map.delete(key)
        },
        async usage() {
          ensureOpen()
          let bytes = 0
          for (const blob of map.values()) bytes += blob.size
          return { count: map.size, bytes }
        },
        async info() {
          ensureOpen()
          return {
            name,
            backend: 'memory',
            persistent: false,
            attempts: [{ backend: 'memory', ok: true, ms: 0 }],
          }
        },
        async close() {
          closed = true
          activeHandles.get(storeKey)?.delete(markClosed)
        },
        async destroy() {
          destroyByKey(storeKey)
        },
      }
    },
    async destroy(name) {
      destroyByKey(storageKey(name))
    },
  }
}
