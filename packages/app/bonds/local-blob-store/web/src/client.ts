/**
 * Page-side client for the dedicated blob worker. Selects the best durable
 * backend by probing with a real write/read-back and rejects with
 * `LocalBlobError('unavailable', ...)` when no durable backend can be opened.
 *
 * @module
 */

import {
  describeBlobError,
  fromBlobWire,
  type LocalBlobAttempt,
  LocalBlobError,
  type LocalBlobSource,
  type LocalBlobStore,
  type LocalBlobStoreInfo,
  type LocalBlobUsage,
} from '@molecule/app-local-blob-store'

import { blobPath } from './names.js'
import type {
  BlobOp,
  BlobRequest,
  BlobResponse,
  BlobResult,
  BlobSimulate,
  WebBlobBackendName,
} from './protocol.js'

/** Internal configuration passed from {@link createProvider} to {@link openWebBlobStore}. */
export interface WebBlobClientConfig {
  namespace: string
  backends: readonly WebBlobBackendName[]
  supersede: boolean
  simulate?: BlobSimulate
}

/** Streams are transferred to the worker in chunks of at most 1 MiB for back-pressure. */
const CHUNK = 1024 * 1024

/** Correlated RPC wrapper around a dedicated blob Web Worker. */
class RemoteWorker {
  private readonly pending = new Map<
    number,
    { resolve: (result: BlobResult) => void; reject: (error: LocalBlobError) => void }
  >()
  private seq = 0

  constructor(private readonly worker: Worker) {
    worker.onmessage = (event) => {
      const response = event.data as BlobResponse
      const entry = this.pending.get(response.id)
      if (!entry) return
      this.pending.delete(response.id)
      if (response.ok) entry.resolve(response.result)
      else entry.reject(fromBlobWire(response.error))
    }
    worker.onerror = (event) =>
      this.stop(
        new LocalBlobError(
          'unavailable',
          `The blob worker failed: ${event.message || 'load error'}`,
        ),
      )
  }

  /** Sends an RPC operation to the worker and awaits its correlated reply. */
  call<T extends BlobResult>(op: BlobOp, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve: resolve as (result: BlobResult) => void, reject })
      this.worker.postMessage({ id, ...op } satisfies BlobRequest, transfer)
    })
  }

  /** Terminates the worker and rejects every pending request with `reason`. */
  stop(reason: LocalBlobError): void {
    this.worker.terminate()
    for (const entry of this.pending.values()) entry.reject(reason)
    this.pending.clear()
  }
}

const closedError = (): LocalBlobError => new LocalBlobError('closed', 'The blob store is closed.')

/**
 * Opens a durable web blob store on the best working backend (`opfs`, then `indexeddb`).
 *
 * @param config - Provider configuration.
 * @param name - Logical store name.
 * @returns Open {@link LocalBlobStore} handle.
 * @throws {LocalBlobError} With code `'unavailable'` when no durable backend can be opened.
 */
export async function openWebBlobStore(
  config: WebBlobClientConfig,
  name: string,
): Promise<LocalBlobStore> {
  const attempts: LocalBlobAttempt[] = []
  let remote: RemoteWorker | null = null
  let backend: WebBlobBackendName | null = null

  if (typeof Worker !== 'undefined') {
    for (const candidate of config.backends) {
      const started = performance.now()
      const trial = new RemoteWorker(
        new Worker(new URL('./blob.worker.js', import.meta.url), {
          type: 'module',
          name: 'localdb-blobs',
        }),
      )
      try {
        await trial.call({
          op: 'init',
          namespace: config.namespace,
          name,
          backend: candidate,
          supersede: config.supersede,
          ...(config.simulate ? { simulate: config.simulate } : {}),
        })
        attempts.push({ backend: candidate, ok: true, ms: Math.round(performance.now() - started) })
        remote = trial
        backend = candidate
        break
      } catch (error) {
        trial.stop(closedError())
        attempts.push({
          backend: candidate,
          ok: false,
          ms: Math.round(performance.now() - started),
          error: describeBlobError(error),
        })
      }
    }
  } else {
    attempts.push({
      backend: 'none',
      ok: false,
      ms: 0,
      error: 'Web Workers are not available in this runtime.',
    })
  }

  if (!remote || !backend) {
    const tried = attempts.map((a) => `${a.backend}: ${a.error ?? 'failed'}`).join('; ')
    throw new LocalBlobError(
      'unavailable',
      `No durable local blob store backend could be opened (${tried || 'none configured'}).`,
    )
  }

  const activeBackend = backend
  const need = (): RemoteWorker => {
    if (!remote) throw closedError()
    return remote
  }

  const putStream = async (
    worker: RemoteWorker,
    key: string,
    stream: ReadableStream<Uint8Array>,
  ): Promise<{ size: number }> => {
    const { write } = await worker.call<{ write: number }>({ op: 'put-begin', key })
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (let offset = 0; offset < value.byteLength; offset += CHUNK) {
          const chunk = value.slice(offset, offset + CHUNK).buffer
          await worker.call({ op: 'put-chunk', write, chunk }, [chunk])
        }
      }
    } catch (error) {
      await worker.call({ op: 'put-abort', write }).catch((_abortError) => {
        // Original stream failure takes precedence over abort cleanup failure.
      })
      await reader.cancel().catch((_cancelError) => {
        // Original stream failure takes precedence over stream cancel failure.
      })
      throw error
    }
    return worker.call<{ size: number }>({ op: 'put-end', write })
  }

  const get = async (key: string): Promise<Blob | null> => {
    blobPath(key)
    return need().call<Blob | null>({ op: 'get', key })
  }

  return {
    name,
    async put(key: string, data: LocalBlobSource) {
      blobPath(key)
      const worker = need()
      if (data instanceof ReadableStream) return putStream(worker, key, data)
      const blob = data instanceof Blob ? data : new Blob([data as BlobPart])
      return worker.call<{ size: number }>({ op: 'put', key, blob })
    },
    get,
    async stream(key) {
      return (await get(key))?.stream() ?? null
    },
    async has(key) {
      blobPath(key)
      return need().call<boolean>({ op: 'has', key })
    },
    async delete(key) {
      blobPath(key)
      return need().call<boolean>({ op: 'delete', key })
    },
    usage: async () => need().call<LocalBlobUsage>({ op: 'usage' }),
    info: async (): Promise<LocalBlobStoreInfo> => {
      need()
      return { name, backend: activeBackend, persistent: true, attempts: [...attempts] }
    },
    async close() {
      remote?.stop(closedError())
      remote = null
    },
    async destroy() {
      if (remote) await remote.call({ op: 'destroy' })
      remote?.stop(closedError())
      remote = null
    },
  }
}
