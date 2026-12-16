import { describe, expect, it } from 'vitest'

import { E2BSandboxProvider } from '../provider.js'
import type { E2BSandboxClientLike, E2BSandboxListItem } from '../types.js'

describe('E2BSandboxProvider.countActive()', () => {
  it('counts running sandboxes passively via state filter without connecting or resuming', async () => {
    const listCalls: Array<Record<string, unknown> | undefined> = []
    let connectCalls = 0
    const items: E2BSandboxListItem[] = [
      { sandboxId: 'sbx-1', state: 'running' },
      { sandboxId: 'sbx-2', state: 'running' },
      { sandboxId: 'sbx-3', state: 'paused' },
    ]
    const client: E2BSandboxClientLike = {
      async create() {
        throw new Error('unexpected create')
      },
      async connect() {
        connectCalls++
        throw new Error('unexpected connect')
      },
      async list(opts) {
        listCalls.push(opts)
        return items
      },
    }

    const provider = new E2BSandboxProvider({ apiKey: 'test' }, client)
    const count = await provider.countActive()

    expect(count).toBe(2)
    expect(connectCalls).toBe(0)
    expect(listCalls).toEqual([{ query: { state: ['running'] } }])
  })

  it('supports object-wrapped sandbox listings from client.list()', async () => {
    const client: E2BSandboxClientLike = {
      async create() {
        throw new Error('unexpected create')
      },
      async connect() {
        throw new Error('unexpected connect')
      },
      async list() {
        return {
          sandboxes: [
            { sandboxId: 'sbx-1', state: 'running' },
            { sandboxId: 'sbx-2' },
            { sandboxId: 'sbx-3', state: 'paused' },
          ],
        }
      },
    }

    const provider = new E2BSandboxProvider({ apiKey: 'test' }, client)
    await expect(provider.countActive()).resolves.toBe(2)
  })

  it('propagates listing failures instead of returning zero', async () => {
    const client: E2BSandboxClientLike = {
      async create() {
        throw new Error('unexpected create')
      },
      async connect() {
        throw new Error('unexpected connect')
      },
      async list() {
        throw new Error('e2b api unavailable')
      },
    }

    const provider = new E2BSandboxProvider({ apiKey: 'test' }, client)
    await expect(provider.countActive()).rejects.toThrow('e2b api unavailable')
  })
})
