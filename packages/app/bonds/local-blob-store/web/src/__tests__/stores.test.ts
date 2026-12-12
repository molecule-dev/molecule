import { describe, expect, it } from 'vitest'

import { blobNamesFor } from '../names.js'
import type { SyncAccessHandle, SyncCapableFile } from '../opfs.js'
import { openOpfsBlobs, writeAllVerified } from '../stores.js'

/** Minimal in-memory OPFS directory/file mock supporting both `move()` and no-`move()` modes. */
function makeFakeOpfsRoot(options: { withMove: boolean; quotaBytes?: number }) {
  const dirs = new Map<string, Map<string, Uint8Array>>()
  const rootFiles = new Map<string, Uint8Array>()

  const totalBytes = (): number => {
    let total = 0
    for (const buf of rootFiles.values()) total += buf.byteLength
    for (const shard of dirs.values()) {
      for (const buf of shard.values()) total += buf.byteLength
    }
    return total
  }

  const makeFileHandle = (bag: Map<string, Uint8Array>, fileName: string): SyncCapableFile => {
    let currentName = fileName
    const handle: Record<string, unknown> = {
      kind: 'file',
      get name() {
        return currentName
      },
      async getFile() {
        const bytes = bag.get(currentName) ?? new Uint8Array(0)
        return new File([bytes.slice()], currentName)
      },
      async createSyncAccessHandle(): Promise<SyncAccessHandle> {
        let data = (bag.get(currentName) ?? new Uint8Array(0)).slice()
        return {
          truncate(size: number) {
            const next = new Uint8Array(size)
            next.set(data.subarray(0, Math.min(size, data.byteLength)))
            data = next
            bag.set(currentName, data)
          },
          write(input: ArrayBufferView | ArrayBuffer, opts?: { at?: number }) {
            const src =
              input instanceof ArrayBuffer
                ? new Uint8Array(input)
                : new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            const at = opts?.at ?? 0
            const end = at + src.byteLength
            const delta = Math.max(0, end - data.byteLength)
            if (options.quotaBytes !== undefined && totalBytes() + delta > options.quotaBytes) {
              // Simulate Chromium returning an unsigned error integer instead of throwing
              return 4294967288
            }
            if (end > data.byteLength) {
              const grown = new Uint8Array(end)
              grown.set(data)
              data = grown
            }
            data.set(src, at)
            bag.set(currentName, data)
            return src.byteLength
          },
          read() {
            return 0
          },
          getSize() {
            return data.byteLength
          },
          flush() {
            bag.set(currentName, data)
          },
          close() {
            bag.set(currentName, data)
          },
        }
      },
    }
    if (options.withMove) {
      handle.move = async (nextName: string) => {
        const bytes = bag.get(currentName) ?? new Uint8Array(0)
        bag.delete(currentName)
        currentName = nextName
        bag.set(nextName, bytes)
      }
    }
    return handle as unknown as SyncCapableFile
  }

  const makeDirHandle = (
    name: string,
    bag: Map<string, Uint8Array>,
    subDirs?: Map<string, Map<string, Uint8Array>>,
  ): FileSystemDirectoryHandle => {
    const dir = {
      kind: 'directory' as const,
      name,
      async getDirectoryHandle(child: string, opts?: { create?: boolean }) {
        if (!subDirs) throw new DOMException('Not found', 'NotFoundError')
        let sub = subDirs.get(child)
        if (!sub) {
          if (!opts?.create) throw new DOMException('Not found', 'NotFoundError')
          sub = new Map()
          subDirs.set(child, sub)
        }
        return makeDirHandle(child, sub)
      },
      async getFileHandle(child: string, opts?: { create?: boolean }) {
        if (!bag.has(child)) {
          if (!opts?.create) throw new DOMException('Not found', 'NotFoundError')
          bag.set(child, new Uint8Array(0))
        }
        return makeFileHandle(bag, child)
      },
      async removeEntry(child: string) {
        if (subDirs?.has(child)) {
          subDirs.delete(child)
          return
        }
        if (!bag.has(child)) throw new DOMException('Not found', 'NotFoundError')
        bag.delete(child)
      },
      async *values() {
        if (subDirs) {
          for (const [subName, sub] of subDirs.entries()) {
            yield makeDirHandle(subName, sub)
          }
        }
        for (const fileName of bag.keys()) {
          yield makeFileHandle(bag, fileName)
        }
      },
    }
    return dir as unknown as FileSystemDirectoryHandle
  }

  return { root: makeDirHandle('blobs', rootFiles, dirs), dirs }
}

describe('@molecule/app-local-blob-store-web OPFS backend', () => {
  it('throws QuotaExceededError when SyncAccessHandle.write returns Chromium huge unsigned error count', () => {
    const fakeHandle: SyncAccessHandle = {
      write: () => 4294967288,
      read: () => 0,
      truncate: () => undefined,
      getSize: () => 0,
      flush: () => undefined,
      close: () => undefined,
    }
    expect(() => writeAllVerified(fakeHandle, new Uint8Array([1, 2, 3]), 0)).toThrowError(
      DOMException,
    )
    try {
      writeAllVerified(fakeHandle, new Uint8Array([1, 2, 3]), 0)
    } catch (error) {
      expect((error as DOMException).name).toBe('QuotaExceededError')
    }
  })

  it.each([
    { label: 'atomic move()', withMove: true },
    { label: 'copy fallback without move()', withMove: false },
  ])('stores, reads, replaces, counts usage, and deletes via $label', async ({ withMove }) => {
    const { root } = makeFakeOpfsRoot({ withMove })
    const store = await openOpfsBlobs(blobNamesFor('app', 'user-1'), {
      rootDirectory: root,
      disableMove: !withMove,
    })

    const w1 = await store.writer('att-1')
    await w1.write(new Uint8Array([1, 2, 3]))
    await w1.write(new Uint8Array([4, 5]))
    expect(await w1.end()).toEqual({ size: 5 })

    expect(await store.has('att-1')).toBe(true)
    const blob = await store.get('att-1')
    expect(blob).not.toBeNull()
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5]))
    expect(await store.usage()).toEqual({ count: 1, bytes: 5 })

    // Aborted write leaves no readable value and is excluded from usage
    const wAbort = await store.writer('att-aborted')
    await wAbort.write(new Uint8Array([9, 9, 9]))
    await wAbort.abort()
    expect(await store.has('att-aborted')).toBe(false)
    expect(await store.usage()).toEqual({ count: 1, bytes: 5 })

    expect(await store.delete('att-1')).toBe(true)
    expect(await store.delete('att-1')).toBe(false)
    expect(await store.usage()).toEqual({ count: 0, bytes: 0 })
  })

  it('cleans up partial files and rejects with QuotaExceededError when quota is hit mid-write', async () => {
    const { root } = makeFakeOpfsRoot({ withMove: true, quotaBytes: 10 })
    const store = await openOpfsBlobs(blobNamesFor('app', 'user-1'), { rootDirectory: root })

    const writer = await store.writer('too-big')
    await expect(writer.write(new Uint8Array(20))).rejects.toMatchObject({
      name: 'QuotaExceededError',
    })
    expect(await store.has('too-big')).toBe(false)
    expect(await store.usage()).toEqual({ count: 0, bytes: 0 })
  })
})
