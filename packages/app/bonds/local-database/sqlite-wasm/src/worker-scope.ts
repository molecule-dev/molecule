/**
 * Dedicated-worker runtime adapter for {@link serveSqlHost}: connects the host
 * to `self`, follower `BroadcastChannel`s, and Web Lock liveness monitoring.
 *
 * @module
 */

import type { HostScope, Pipe } from './host.js'
import { databaseNamesFor } from './names.js'
import type { FromWorker, Simulate, ToWorker } from './protocol.js'

/** Minimal dedicated-worker global port surface. */
export interface WorkerPort {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

const isWorkerPort = (scope: object): scope is WorkerPort =>
  'postMessage' in scope &&
  typeof scope.postMessage === 'function' &&
  'addEventListener' in scope &&
  typeof scope.addEventListener === 'function'

/**
 * Returns the dedicated worker global message port, throwing if imported on the
 * main DOM thread.
 *
 * @returns Worker global port.
 */
export function workerPort(): WorkerPort {
  const scope: object = globalThis
  if (typeof document !== 'undefined' || !isWorkerPort(scope)) {
    throw new Error('This module runs in a dedicated worker only.')
  }
  return scope
}

/**
 * Builds the browser {@link HostScope} backed by dedicated worker `postMessage`,
 * per-follower `BroadcastChannel`s, and Web Lock client liveness detection.
 *
 * @returns Browser {@link HostScope}.
 */
export function workerScope(): HostScope {
  const port = workerPort()
  return {
    self: {
      post: (message: FromWorker) => port.postMessage(message),
      listen: (handler) =>
        port.addEventListener('message', (event) => handler(event.data as ToWorker)),
      close: () => undefined,
    },
    channel(init, clientId): Pipe {
      const channel = new BroadcastChannel(
        databaseNamesFor(init.namespace, init.name).channel(clientId),
      )
      return {
        post: (message) => channel.postMessage(message),
        listen: (handler) => {
          channel.onmessage = (event) => handler(event.data as ToWorker)
        },
        close: () => channel.close(),
      }
    },
    whenGone: (init, clientId) =>
      navigator.locks.request(
        databaseNamesFor(init.namespace, init.name).clientLock(clientId),
        () => undefined,
      ),
  }
}

/**
 * Applies test-only storage failure simulation inside the worker (only invoked
 * when the provider was created through `@molecule/app-local-database-sqlite-wasm/testing`).
 *
 * @param simulate - Optional failure switches.
 */
export function applySimulation(simulate: Simulate | undefined): void {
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

/**
 * Sleeps for `ms` milliseconds.
 *
 * @param ms - Delay in milliseconds.
 * @returns Promise resolving after `ms`.
 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))
