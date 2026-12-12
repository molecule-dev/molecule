/**
 * Dedicated blob worker: each page owns its own blob worker (no multi-tab
 * owner election is needed because each key maps to a single file or record).
 *
 * @module
 */

import { LocalBlobError, toBlobWire } from '@molecule/app-local-blob-store'

import { deleteIndexedDb } from './idb.js'
import { blobNamesFor } from './names.js'
import type { BlobRequest, BlobResponse, BlobResult, BlobSimulate } from './protocol.js'
import { type BlobBackend, type BlobWriter, openIndexedDbBlobs, openOpfsBlobs } from './stores.js'

interface WorkerPort {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

const isWorkerPort = (scope: object): scope is WorkerPort =>
  'postMessage' in scope &&
  typeof scope.postMessage === 'function' &&
  'addEventListener' in scope &&
  typeof scope.addEventListener === 'function'

/** Returns the dedicated worker port, throwing if imported on the main thread. */
function workerPort(): WorkerPort {
  const scope: object = globalThis
  if (typeof document !== 'undefined' || !isWorkerPort(scope)) {
    throw new Error('This module runs in a dedicated worker only.')
  }
  return scope
}

/** Applies test-only OPFS/IndexedDB failure simulation inside the worker. */
function applySimulation(simulate: BlobSimulate | undefined): void {
  if (simulate?.opfsBlocked && typeof navigator !== 'undefined' && navigator.storage) {
    Object.defineProperty(navigator.storage, 'getDirectory', {
      configurable: true,
      value: () =>
        Promise.reject(
          new DOMException('Simulated: storage directory access is denied.', 'SecurityError'),
        ),
    })
  }
  if (simulate?.indexedDbBlocked && typeof indexedDB !== 'undefined') {
    Object.defineProperty(indexedDB, 'open', {
      configurable: true,
      value: () => {
        throw new DOMException('Simulated: IndexedDB is denied.', 'SecurityError')
      },
    })
  }
}

const port = workerPort()
const reply = (response: BlobResponse): void => port.postMessage(response)

let backend: BlobBackend | null = null
const writers = new Map<number, BlobWriter>()
let writeSeq = 0

const need = (): BlobBackend => {
  if (!backend) throw new LocalBlobError('closed', 'The blob store is not open.')
  return backend
}

const writerOf = (write: number): BlobWriter => {
  const writer = writers.get(write)
  if (!writer) throw new LocalBlobError('invalid', 'The blob write has ended.')
  return writer
}

/** Executes one blob worker RPC request against the active backend. */
async function handle(request: BlobRequest): Promise<BlobResult> {
  switch (request.op) {
    case 'init': {
      applySimulation(request.simulate)
      const names = blobNamesFor(request.namespace, request.name)
      if (request.backend === 'opfs') {
        backend = await openOpfsBlobs(names, {
          disableMove: request.simulate?.disableOpfsMove === true,
        })
        if (request.supersede) {
          void deleteIndexedDb(names.idbBlobs).catch((_error) => {
            // Best-effort cleanup of stale fallback database.
          })
        }
      } else {
        backend = await openIndexedDbBlobs(names)
      }
      return null
    }
    case 'put': {
      const writer = await need().writer(request.key)
      const reader = request.blob.stream().getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await writer.write(value)
        }
      } catch (error) {
        await writer.abort().catch((_abortError) => {
          // Original write failure takes precedence over abort cleanup failure.
        })
        await reader.cancel().catch((_cancelError) => {
          // Original write failure takes precedence over stream cancel failure.
        })
        throw error
      }
      return writer.end()
    }
    case 'put-begin': {
      const write = ++writeSeq
      writers.set(write, await need().writer(request.key))
      return { write }
    }
    case 'put-chunk':
      try {
        await writerOf(request.write).write(new Uint8Array(request.chunk))
      } catch (error) {
        writers.delete(request.write)
        throw error
      }
      return null
    case 'put-end': {
      const writer = writerOf(request.write)
      writers.delete(request.write)
      return writer.end()
    }
    case 'put-abort': {
      const writer = writers.get(request.write)
      writers.delete(request.write)
      await writer?.abort()
      return null
    }
    case 'get':
      return need().get(request.key)
    case 'has':
      return need().has(request.key)
    case 'delete':
      return need().delete(request.key)
    case 'usage':
      return need().usage()
    case 'destroy': {
      const store = need()
      backend = null
      for (const writer of writers.values()) {
        await writer.abort().catch((_error) => {
          // Best-effort abort during store destruction.
        })
      }
      writers.clear()
      await store.destroy()
      return null
    }
  }
}

port.addEventListener('message', (event) => {
  const request = event.data as BlobRequest
  handle(request).then(
    (result) => reply({ id: request.id, ok: true, result }),
    (error: unknown) => reply({ id: request.id, ok: false, error: toBlobWire(error) }),
  )
})
