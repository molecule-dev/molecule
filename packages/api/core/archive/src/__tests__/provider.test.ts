/**
 * Tests for the archive bond accessors and convenience functions.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'

import { ArchiveError } from '../errors.js'
import {
  BOND_TYPE,
  createArchive,
  extractArchive,
  getProvider,
  hasProvider,
  listArchive,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { ArchiveEntry, ArchiveProvider } from '../types.js'

const entry = (path: string, data: string, overrides: Partial<ArchiveEntry> = {}): ArchiveEntry => {
  const bytes = new TextEncoder().encode(data)
  return {
    path,
    data: bytes,
    size: bytes.byteLength,
    compressedSize: bytes.byteLength,
    isDirectory: false,
    ...overrides,
  }
}

const makeProvider = (entries: ArchiveEntry[] = [entry('a.txt', 'hello')]) => {
  const archive = new Uint8Array([1, 2, 3])
  return {
    name: 'fake',
    contentType: 'application/x-fake',
    extension: 'fake',
    create: vi.fn(async () => archive),
    list: vi.fn(async () => entries.map(({ data: _data, ...info }) => info)),
    extract: vi.fn(async () => entries),
  } satisfies ArchiveProvider
}

const rejectionCode = async (promise: Promise<unknown>): Promise<string> => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ArchiveError)
  return (error as ArchiveError).code
}

describe('archive bond accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('uses the bond category "archive"', () => {
    expect(BOND_TYPE).toBe('archive')
  })

  it('reports no provider before one is bonded', () => {
    expect(hasProvider()).toBe(false)
    expect(getProvider()).toBeUndefined()
    expect(() => requireProvider()).toThrow()
  })

  it('returns the bonded provider', () => {
    const provider = makeProvider()
    setProvider(provider)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(provider)
    expect(requireProvider()).toBe(provider)
  })

  it('rejects every convenience function when no provider is bonded', async () => {
    await expect(createArchive([])).rejects.toThrow()
    await expect(listArchive(new Uint8Array())).rejects.toThrow()
    await expect(extractArchive(new Uint8Array())).rejects.toThrow()
  })
})

describe('archive convenience functions', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('createArchive delegates entries and options to the provider', async () => {
    const provider = makeProvider()
    setProvider(provider)
    const entries = [{ path: 'a.txt', data: 'x' }]
    const result = await createArchive(entries, { level: 9, comment: 'hi' })
    expect(provider.create).toHaveBeenCalledWith(entries, { level: 9, comment: 'hi' })
    expect(result).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('listArchive and extractArchive delegate and return what the provider returned', async () => {
    const provider = makeProvider()
    setProvider(provider)
    const archive = new Uint8Array([9])
    await expect(listArchive(archive, { maxEntries: 5 })).resolves.toEqual([
      { path: 'a.txt', size: 5, compressedSize: 5, isDirectory: false },
    ])
    expect(provider.list).toHaveBeenCalledWith(archive, { maxEntries: 5 })
    const extracted = await extractArchive(archive)
    expect(extracted).toHaveLength(1)
    expect(new TextDecoder().decode(extracted[0].data)).toBe('hello')
    expect(provider.extract).toHaveBeenCalledWith(archive, undefined)
  })

  it('throws RangeError for an invalid limit before calling the provider', async () => {
    const provider = makeProvider()
    setProvider(provider)
    await expect(listArchive(new Uint8Array(), { maxEntries: 0 })).rejects.toThrow(RangeError)
    await expect(
      extractArchive(new Uint8Array(), { maxCompressionRatio: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(RangeError)
    expect(provider.list).not.toHaveBeenCalled()
    expect(provider.extract).not.toHaveBeenCalled()
  })

  describe('re-checks the provider output', () => {
    it.each(['../escape.txt', '/etc/passwd', 'a\\b.txt'])(
      'refuses the unsafe path %j from a faulty provider',
      async (path) => {
        setProvider(makeProvider([entry(path, 'x')]))
        expect(await rejectionCode(extractArchive(new Uint8Array()))).toBe('unsafe-path')
        expect(await rejectionCode(listArchive(new Uint8Array()))).toBe('unsafe-path')
      },
    )

    it('refuses an unnormalized path from a faulty provider', async () => {
      setProvider(makeProvider([entry('./a//b.txt', 'x')]))
      expect(await rejectionCode(extractArchive(new Uint8Array()))).toBe('unsafe-path')
    })

    it('refuses colliding paths from a faulty provider', async () => {
      setProvider(makeProvider([entry('A.txt', 'x'), entry('a.txt', 'y')]))
      expect(await rejectionCode(extractArchive(new Uint8Array()))).toBe('duplicate-path')
    })

    it('enforces the caller limits on the provider output', async () => {
      setProvider(makeProvider([entry('a.txt', 'x'), entry('b.txt', 'y')]))
      expect(await rejectionCode(extractArchive(new Uint8Array(), { maxEntries: 1 }))).toBe(
        'too-many-entries',
      )
      expect(
        await rejectionCode(extractArchive(new Uint8Array(), { maxTotalUncompressedBytes: 1 })),
      ).toBe('archive-too-large')
      await expect(
        extractArchive(new Uint8Array(), { allowDirectories: false }),
      ).resolves.toHaveLength(2)
    })

    it('refuses a nested path from a faulty provider when allowDirectories is false', async () => {
      setProvider(makeProvider([entry('dir/a.txt', 'x')]))
      expect(
        await rejectionCode(extractArchive(new Uint8Array(), { allowDirectories: false })),
      ).toBe('directory-not-allowed')
    })

    it('enforces the default limits on the provider output', async () => {
      const huge = { ...entry('huge.bin', ''), size: 51 * 1024 * 1024, data: new Uint8Array() }
      setProvider(makeProvider([huge]))
      expect(await rejectionCode(listArchive(new Uint8Array()))).toBe('entry-too-large')
    })

    it('refuses contents whose length differs from the declared size', async () => {
      setProvider(makeProvider([entry('a.txt', 'hello', { size: 4, compressedSize: 4 })]))
      expect(await rejectionCode(extractArchive(new Uint8Array()))).toBe('size-mismatch')
    })
  })
})
