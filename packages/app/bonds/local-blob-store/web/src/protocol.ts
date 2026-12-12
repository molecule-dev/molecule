/**
 * Worker RPC protocol between a page and its dedicated blob worker.
 *
 * @module
 */

import type { LocalBlobUsage, WireBlobError } from '@molecule/app-local-blob-store'

/** Durable web backends supported by `@molecule/app-local-blob-store-web`. */
export type WebBlobBackendName = 'opfs' | 'indexeddb'

/** Test-only failure simulation switches (exposed exclusively via `/testing`). */
export interface BlobSimulate {
  /** Reject `navigator.storage.getDirectory()` with `SecurityError`. */
  opfsBlocked?: boolean
  /** Throw `SecurityError` from `indexedDB.open()`. */
  indexedDbBlocked?: boolean
  /** Force OPFS writes to take the copy fallback path instead of `FileSystemFileHandle.move()`. */
  disableOpfsMove?: boolean
}

/** Operations sent from page to blob worker. */
export type BlobOp =
  | {
      op: 'init'
      namespace: string
      name: string
      backend: WebBlobBackendName
      supersede: boolean
      simulate?: BlobSimulate
    }
  | { op: 'put'; key: string; blob: Blob }
  | { op: 'put-begin'; key: string }
  | { op: 'put-chunk'; write: number; chunk: ArrayBuffer }
  | { op: 'put-end'; write: number }
  | { op: 'put-abort'; write: number }
  | { op: 'get'; key: string }
  | { op: 'has'; key: string }
  | { op: 'delete'; key: string }
  | { op: 'usage' }
  | { op: 'destroy' }

/** Request envelope sent to the blob worker. */
export type BlobRequest = { id: number } & BlobOp

/** Payload returned on a successful worker operation. */
export type BlobResult =
  null | boolean | Blob | LocalBlobUsage | { size: number } | { write: number }

/** Response envelope returned by the blob worker. */
export type BlobResponse =
  { id: number; ok: true; result: BlobResult } | { id: number; ok: false; error: WireBlobError }
