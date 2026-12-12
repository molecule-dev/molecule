import { describe, expect, it } from 'vitest'

import { LocalBlobError } from '@molecule/app-local-blob-store'

import { createProvider } from '../provider.js'
import { createMemoryProvider } from '../testing.js'

describe('@molecule/app-local-blob-store-web provider & /testing memory provider', () => {
  it('rejects missing/invalid namespace and rejects open() with unavailable in Node (no Workers)', async () => {
    expect(() => createProvider({ namespace: '' })).toThrowError(LocalBlobError)
    const provider = createProvider({ namespace: 'test-app' })
    await expect(provider.open({ name: 'user-1' })).rejects.toMatchObject({
      code: 'unavailable',
    })
  })

  it('createMemoryProvider supports Blob, Uint8Array, ArrayBuffer, and ReadableStream round-trips', async () => {
    const provider = createMemoryProvider()
    const store = await provider.open({ name: 'user-1' })

    expect(await store.info()).toMatchObject({
      name: 'user-1',
      backend: 'memory',
      persistent: false,
    })

    // Uint8Array
    expect(await store.put('k1', new Uint8Array([10, 20, 30]))).toEqual({ size: 3 })
    // ArrayBuffer
    const ab = new Uint8Array([40, 50]).buffer
    expect(await store.put('k2', ab)).toEqual({ size: 2 })
    // Blob
    expect(await store.put('k3', new Blob(['hello']))).toEqual({ size: 5 })
    // ReadableStream
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4, 5]))
        controller.close()
      },
    })
    expect(await store.put('k4', stream)).toEqual({ size: 5 })

    expect(await store.has('k4')).toBe(true)
    expect(await store.usage()).toEqual({ count: 4, bytes: 15 })

    const readStream = await store.stream('k4')
    expect(readStream).not.toBeNull()
    const reader = readStream!.getReader()
    const collected: number[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      collected.push(...value)
    }
    expect(collected).toEqual([1, 2, 3, 4, 5])

    // Failing stream leaves no value behind
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([7]))
        controller.error(new Error('network cut'))
      },
    })
    await expect(store.put('k5', brokenStream)).rejects.toThrow('network cut')
    expect(await store.has('k5')).toBe(false)

    // Destroy closes active handles and clears data
    const secondHandle = await provider.open({ name: 'user-1' })
    await provider.destroy('user-1')
    await expect(store.has('k1')).rejects.toMatchObject({ code: 'closed' })
    await expect(secondHandle.get('k1')).rejects.toMatchObject({ code: 'closed' })

    const reopened = await provider.open({ name: 'user-1' })
    expect(await reopened.usage()).toEqual({ count: 0, bytes: 0 })
    await reopened.close()
  })
})
