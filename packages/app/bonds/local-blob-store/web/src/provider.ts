/**
 * Web provider factory for `@molecule/app-local-blob-store`.
 *
 * @module
 */

import type { LocalBlobStoreProvider } from '@molecule/app-local-blob-store'

import { openWebBlobStore } from './client.js'
import { deleteIndexedDb } from './idb.js'
import { blobNamesFor, validateNamespace } from './names.js'
import { opfsDirectory, opfsRemoveTree } from './opfs.js'
import type { BlobSimulate, WebBlobBackendName } from './protocol.js'

/** Default storage namespace used when {@link WebBlobStoreProviderOptions.namespace} is omitted. */
const DEFAULT_NAMESPACE = 'molecule'

/** Configuration for {@link createProvider}. */
export interface WebBlobStoreProviderOptions {
  /**
   * Prefix isolating this app's OPFS directories and IndexedDB databases.
   * Must match `/^[a-z0-9_-]{1,64}$/`. Defaults to `'molecule'`; pass an
   * app-specific name if multiple apps share an origin.
   */
  namespace?: string
  /** Backends to probe, best first. Defaults to `['opfs', 'indexeddb']`. */
  backends?: readonly WebBlobBackendName[]
  /**
   * When `true` (default), opening on OPFS removes any leftover IndexedDB blob
   * database for the same store name.
   */
  supersede?: boolean
}

const settle = async (work: Promise<unknown>): Promise<void> => {
  await work.catch((_error) => {
    // Best-effort cleanup across backends that may be missing or empty.
  })
}

/**
 * Internal builder accepting optional `simulate` (exposed only through `/testing`).
 *
 * @param options - Provider configuration.
 * @param simulate - Optional test-only failure simulation switches.
 * @returns A {@link LocalBlobStoreProvider}.
 */
export function buildWebBlobStoreProvider(
  options: WebBlobStoreProviderOptions = {},
  simulate?: BlobSimulate,
): LocalBlobStoreProvider {
  const namespace = validateNamespace(
    options.namespace === undefined ? DEFAULT_NAMESPACE : options.namespace,
  )
  const backends = options.backends ?? (['opfs', 'indexeddb'] as const)
  const supersede = options.supersede ?? true
  const config = { namespace, backends, supersede, ...(simulate ? { simulate } : {}) }

  const removeEmptyAccountDir = async (name: string): Promise<void> => {
    const names = blobNamesFor(namespace, name)
    const root = await opfsDirectory(names.opfsRoot, false)
    // Non-recursive: removes the account folder only if nothing else (e.g. SQLite) lives in it.
    await root?.removeEntry(names.key)
  }

  return {
    open: ({ name }) => {
      blobNamesFor(namespace, name)
      return openWebBlobStore(config, name)
    },
    async destroy(name) {
      const names = blobNamesFor(namespace, name)
      await Promise.all([
        settle(opfsRemoveTree(names.opfsBlobDir)),
        settle(deleteIndexedDb(names.idbBlobs)),
      ])
      await settle(removeEmptyAccountDir(name))
    },
  }
}

/**
 * Creates a web OPFS + IndexedDB provider implementing {@link LocalBlobStoreProvider}.
 *
 * Nothing runs at import time; the dedicated worker is spawned lazily on first `open()`.
 *
 * @param options - Optional provider options (`namespace` defaults to `'molecule'`).
 * @returns A {@link LocalBlobStoreProvider}.
 */
export function createProvider(options: WebBlobStoreProviderOptions = {}): LocalBlobStoreProvider {
  return buildWebBlobStoreProvider(options)
}
