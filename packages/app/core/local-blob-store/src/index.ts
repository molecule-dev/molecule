/**
 * Provider-neutral client-side binary blob store interface, typed errors, and
 * bond accessors for Molecule apps.
 *
 * Keeps opaque byte values by key (such as attachment payloads too large for a
 * database row). Wire a concrete provider once at app startup (for example
 * `@molecule/app-local-blob-store-web` in browsers), then open stores through
 * {@link openLocalBlobStore}.
 *
 * @example
 * ```ts
 * import { openLocalBlobStore } from '@molecule/app-local-blob-store'
 *
 * const blobs = await openLocalBlobStore({ name: 'user-123' })
 * await blobs.put('sha256-abc', new Uint8Array([1, 2, 3]))
 * const file = await blobs.get('sha256-abc')
 * await blobs.close()
 * ```
 *
 * @module
 */

export * from './errors.js'
export * from './provider.js'
export * from './types.js'
