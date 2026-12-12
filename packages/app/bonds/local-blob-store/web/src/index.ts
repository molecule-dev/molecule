/**
 * Web OPFS and IndexedDB binary blob store provider for
 * `@molecule/app-local-blob-store`.
 *
 * Stores one file per key in the Origin Private File System (sharded across
 * 256 directories inside a dedicated worker with streaming back-pressure and
 * write-count quota verification), falling back to IndexedDB `Blob` records
 * when OPFS is unavailable or blocked. Rejects `open()` with
 * `LocalBlobError('unavailable')` when no durable backend can be opened.
 *
 * @example
 * ```ts
 * import { openLocalBlobStore, setProvider } from '@molecule/app-local-blob-store'
 * import { createProvider } from '@molecule/app-local-blob-store-web'
 *
 * setProvider(createProvider({ namespace: 'my-app' })) // or createProvider() (defaults to 'molecule')
 * const blobs = await openLocalBlobStore({ name: 'user-123' })
 * await blobs.put('att-1', new Uint8Array([1, 2, 3, 4]))
 * const blob = await blobs.get('att-1')
 * await blobs.close()
 * ```
 *
 * @remarks
 * **Testing:** For unit tests in Node, import `createMemoryProvider()` from
 * `@molecule/app-local-blob-store-web/testing`, or `createTestProvider({ namespace, simulate })`
 * in Playwright to test IndexedDB fallback and the Safari <26 copy-fallback path.
 *
 * **Offline PWA caching:** Declares `molecule.pwaPrecache` for its dedicated
 * blob worker so apps using `@molecule/app-vite-config-default` precache it
 * automatically.
 *
 * **Browser support:**
 *
 * | Browser and mode | Expected backend | Notes |
 * | --- | --- | --- |
 * | Chromium, normal | `opfs` | Verified end-to-end |
 * | Chromium, incognito | `opfs` | Ephemeral to incognito window |
 * | Brave, normal | `opfs` | OPFS supported |
 * | Firefox 111+, normal | `opfs` | Supported per MDN |
 * | Firefox, private | `indexeddb` | Session-scoped fallback |
 * | Safari 16.4+, normal | `opfs` | Uses copy fallback prior to Safari 26 `move()` |
 * | Safari, private | `indexeddb` or `unavailable` | Depends on Safari version |
 *
 * @module
 */

export type { WebBlobBackendName } from './protocol.js'
export { createProvider, type WebBlobStoreProviderOptions } from './provider.js'
