import { afterEach, describe, expect, it } from 'vitest'

import { openWebDatabase } from '../client.js'
import type { FromWorker, InitMessage, ToWorker } from '../protocol.js'

class FakeBroadcastChannel {
  static hubs = new Map<string, Set<FakeBroadcastChannel>>()
  onmessage: ((event: { data: unknown }) => void) | null = null
  closed = false

  constructor(readonly name: string) {
    let set = FakeBroadcastChannel.hubs.get(name)
    if (!set) {
      set = new Set()
      FakeBroadcastChannel.hubs.set(name, set)
    }
    set.add(this)
  }

  postMessage(data: unknown): void {
    if (this.closed) return
    const peers = FakeBroadcastChannel.hubs.get(this.name)
    if (!peers) return
    const payload = structuredClone(data)
    for (const peer of peers) {
      if (peer === this || peer.closed) continue
      queueMicrotask(() => {
        if (!peer.closed) peer.onmessage?.({ data: structuredClone(payload) })
      })
    }
  }

  close(): void {
    this.closed = true
    FakeBroadcastChannel.hubs.get(this.name)?.delete(this)
  }
}

class FakeLockManager {
  private queues = new Map<string, Promise<void>>()

  request(name: string, callback: () => Promise<unknown> | unknown): Promise<unknown> {
    const previous = this.queues.get(name) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    this.queues.set(name, next)
    return previous.then(async () => {
      try {
        return await callback()
      } finally {
        release()
      }
    })
  }
}

const origBroadcastChannel = globalThis.BroadcastChannel
const origWorker = globalThis.Worker
const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')

afterEach(() => {
  FakeBroadcastChannel.hubs.clear()
  if (origBroadcastChannel === undefined) {
    // @ts-expect-error restoring global
    delete globalThis.BroadcastChannel
  } else {
    globalThis.BroadcastChannel = origBroadcastChannel
  }
  if (origWorker === undefined) {
    // @ts-expect-error restoring global
    delete globalThis.Worker
  } else {
    globalThis.Worker = origWorker
  }
  if (origLocks) {
    Object.defineProperty(navigator, 'locks', origLocks)
  } else {
    // @ts-expect-error restoring navigator property
    delete navigator.locks
  }
})

describe('web database client multi-tab coordination', () => {
  it('prevents queued tabs from re-creating an empty database after destroy()', async () => {
    const spawned: string[] = []
    const locks = new FakeLockManager()

    class FakeWorker {
      onmessage: ((event: { data: FromWorker }) => void) | null = null
      onerror: ((event: { message?: string }) => void) | null = null
      private initMsg: InitMessage | null = null
      private followers = new Map<string, FakeBroadcastChannel>()
      terminated = false

      constructor(url: URL) {
        spawned.push(url.href)
      }

      postMessage(message: ToWorker): void {
        if (this.terminated) return
        if (message.t === 'init') {
          this.initMsg = message
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                t: 'init',
                ok: true,
                info: {
                  name: message.name,
                  backend: message.backend,
                  persistent: message.backend !== 'memory',
                  engine: 'fake-sqlite',
                  fts5: true,
                  schemaVersion: 0,
                  attempts: [],
                },
              },
            })
          })
        } else if (message.t === 'attach' && this.initMsg) {
          const chName = `${this.initMsg.namespace}:${this.initMsg.name}:client:${message.client}`
          const ch = new FakeBroadcastChannel(chName)
          ch.onmessage = (event) => {
            const req = event.data as ToWorker
            if (req.t === 'req' && req.op === 'destroy') {
              ch.postMessage({ t: 'res', id: req.id, ok: true, result: null } satisfies FromWorker)
              this.onmessage?.({ data: { t: 'destroyed' } })
              for (const f of this.followers.values()) f.postMessage({ t: 'destroyed' })
            }
          }
          this.followers.set(message.client, ch)
          ch.postMessage({ t: 'attached', owner: this.initMsg.owner } satisfies FromWorker)
        } else if (message.t === 'req' && message.op === 'destroy') {
          queueMicrotask(() => {
            this.onmessage?.({ data: { t: 'res', id: message.id, ok: true, result: null } })
            this.onmessage?.({ data: { t: 'destroyed' } })
            for (const f of this.followers.values()) f.postMessage({ t: 'destroyed' })
          })
        } else if (message.t === 'shutdown') {
          queueMicrotask(() => this.onmessage?.({ data: { t: 'shutdown' } }))
        }
      }

      terminate(): void {
        this.terminated = true
        for (const ch of this.followers.values()) ch.close()
        this.followers.clear()
      }
    }

    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel
    globalThis.Worker = FakeWorker as unknown as typeof Worker
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })

    const config = {
      namespace: 'app',
      backends: ['opfs', 'indexeddb', 'memory'] as const,
      supersede: true,
    }

    const owner = await openWebDatabase(config, 'acct-1', [])
    const follower = await openWebDatabase(config, 'acct-1', [])
    expect(spawned).toHaveLength(1)

    const eventsOwner: string[] = []
    const eventsFollower: string[] = []
    owner.subscribe((e) => eventsOwner.push(e.type))
    follower.subscribe((e) => eventsFollower.push(e.type))

    // Follower invokes destroy(); owner must broadcast destroyed on control BEFORE
    // releasing ownerLock so neither follower nor any queued tab spawns a worker.
    await follower.destroy()
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(spawned).toHaveLength(1)
    expect(eventsOwner).toEqual(['destroyed'])
    expect(eventsFollower).toEqual(['destroyed'])
    await expect(owner.query('SELECT 1')).rejects.toMatchObject({ code: 'closed' })
    await expect(follower.query('SELECT 1')).rejects.toMatchObject({ code: 'closed' })
  })

  it('falls back to memory only when Web Locks are absent', async () => {
    const requestedBackends: string[] = []

    class MemoryOnlyWorker {
      onmessage: ((event: { data: FromWorker }) => void) | null = null
      onerror: ((event: { message?: string }) => void) | null = null

      postMessage(message: ToWorker): void {
        if (message.t === 'init') {
          requestedBackends.push(message.backend)
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                t: 'init',
                ok: true,
                info: {
                  name: message.name,
                  backend: message.backend,
                  persistent: false,
                  engine: 'fake-sqlite (memory)',
                  fts5: true,
                  schemaVersion: 0,
                  attempts: [],
                },
              },
            })
          })
        } else if (message.t === 'shutdown') {
          queueMicrotask(() => this.onmessage?.({ data: { t: 'shutdown' } }))
        }
      }

      terminate(): void {
        // noop
      }
    }

    // @ts-expect-error simulating browser without BroadcastChannel
    delete globalThis.BroadcastChannel
    globalThis.Worker = MemoryOnlyWorker as unknown as typeof Worker

    const db = await openWebDatabase(
      { namespace: 'app', backends: ['opfs', 'indexeddb', 'memory'], supersede: true },
      'acct-2',
      [],
    )
    expect(requestedBackends).toEqual(['memory'])
    await db.close()
  })
})
