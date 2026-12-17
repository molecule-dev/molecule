/**
 * Tests for extraction limits (Zip Bomb defense).
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { ArchiveError } from '../errors.js'
import {
  ARCHIVE_RATIO_GRACE_BYTES,
  ArchiveLimitGuard,
  DEFAULT_ARCHIVE_EXTRACT_LIMITS,
  formatArchiveBytes,
  resolveArchiveExtractLimits,
} from '../limits.js'
import type { ArchiveExtractOptions } from '../types.js'

const MIB = 1024 * 1024

const codeOf = (run: () => void): string | undefined => {
  try {
    run()
  } catch (error) {
    if (error instanceof ArchiveError) return error.code
    throw error
  }
  return undefined
}

describe('resolveArchiveExtractLimits', () => {
  it('defaults to 1000 entries, 50 MiB per entry, 200 MiB total, ratio 100, directories allowed', () => {
    expect(resolveArchiveExtractLimits()).toEqual({
      maxEntries: 1000,
      maxEntryUncompressedBytes: 50 * MIB,
      maxTotalUncompressedBytes: 200 * MIB,
      maxCompressionRatio: 100,
      allowDirectories: true,
    })
    expect(Object.isFrozen(DEFAULT_ARCHIVE_EXTRACT_LIMITS)).toBe(true)
  })

  it('takes every value the caller passes', () => {
    const options: Required<ArchiveExtractOptions> = {
      maxEntries: 5,
      maxEntryUncompressedBytes: 10,
      maxTotalUncompressedBytes: 20,
      maxCompressionRatio: 2.5,
      allowDirectories: false,
    }
    expect(resolveArchiveExtractLimits(options)).toEqual(options)
  })

  it.each(['maxEntries', 'maxEntryUncompressedBytes', 'maxTotalUncompressedBytes'] as const)(
    'refuses a %s that is not a positive safe integer',
    (name) => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
        expect(() => resolveArchiveExtractLimits({ [name]: value })).toThrow(RangeError)
      }
    },
  )

  it('refuses a maxCompressionRatio below 1 or not finite', () => {
    for (const value of [0, 0.5, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveArchiveExtractLimits({ maxCompressionRatio: value })).toThrow(RangeError)
    }
  })

  it('refuses a non-boolean allowDirectories', () => {
    expect(() =>
      resolveArchiveExtractLimits({ allowDirectories: 'no' as unknown as boolean }),
    ).toThrow(RangeError)
  })
})

describe('formatArchiveBytes', () => {
  it('prints whole MiB, whole KiB, else bytes', () => {
    expect(formatArchiveBytes(50 * MIB)).toBe('50 MiB')
    expect(formatArchiveBytes(100 * 1024)).toBe('100 KiB')
    expect(formatArchiveBytes(1500)).toBe('1500 bytes')
    expect(formatArchiveBytes(0)).toBe('0 bytes')
  })
})

describe('ArchiveLimitGuard', () => {
  const file = (path: string, size: number, compressedSize = size) => ({
    path,
    isDirectory: false,
    size,
    compressedSize,
  })

  it('refuses a declared entry count over maxEntries before any entry is read', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits({ maxEntries: 2 }))
    expect(codeOf(() => guard.checkEntryCount(2))).toBeUndefined()
    expect(codeOf(() => guard.checkEntryCount(3))).toBe('too-many-entries')
  })

  it('refuses the entry past maxEntries', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits({ maxEntries: 2 }))
    guard.addEntry(file('a', 1))
    guard.addEntry(file('b', 1))
    expect(codeOf(() => guard.addEntry(file('c', 1)))).toBe('too-many-entries')
  })

  it('refuses an entry over maxEntryUncompressedBytes, naming it and the limit', () => {
    const guard = new ArchiveLimitGuard(
      resolveArchiveExtractLimits({ maxEntryUncompressedBytes: MIB }),
    )
    guard.addEntry(file('ok.bin', MIB))
    let caught: unknown
    try {
      guard.addEntry(file('big.bin', MIB + 1))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ArchiveError)
    expect((caught as ArchiveError).code).toBe('entry-too-large')
    expect((caught as ArchiveError).statusCode).toBe(413)
    expect((caught as ArchiveError).entryPath).toBe('big.bin')
    expect((caught as ArchiveError).message).toContain('"big.bin"')
    expect((caught as ArchiveError).message).toContain('1 MiB')
  })

  it('refuses the entry that takes the running total over maxTotalUncompressedBytes', () => {
    const guard = new ArchiveLimitGuard(
      resolveArchiveExtractLimits({ maxTotalUncompressedBytes: 100 }),
    )
    guard.addEntry(file('a', 60))
    guard.addEntry(file('b', 40))
    expect(codeOf(() => guard.addEntry(file('c', 1)))).toBe('archive-too-large')
  })

  it('refuses an entry past maxCompressionRatio above the grace size', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits({ maxCompressionRatio: 10 }))
    const size = ARCHIVE_RATIO_GRACE_BYTES + 1000
    expect(codeOf(() => guard.addEntry(file('at-limit', size, size / 10)))).toBeUndefined()
    expect(codeOf(() => guard.addEntry(file('over', size, size / 10 - 1)))).toBe(
      'compression-ratio-exceeded',
    )
  })

  it('treats a zero compressed size as an infinite ratio', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits())
    expect(codeOf(() => guard.addEntry(file('zero', ARCHIVE_RATIO_GRACE_BYTES + 1, 0)))).toBe(
      'compression-ratio-exceeded',
    )
  })

  it('exempts entries up to the grace size from the ratio limit', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits({ maxCompressionRatio: 2 }))
    expect(
      codeOf(() => guard.addEntry(file('small', ARCHIVE_RATIO_GRACE_BYTES, 10))),
    ).toBeUndefined()
  })

  it('refuses directories and nested paths when allowDirectories is false', () => {
    const guard = new ArchiveLimitGuard(resolveArchiveExtractLimits({ allowDirectories: false }))
    guard.addEntry(file('flat.txt', 1))
    expect(
      codeOf(() => guard.addEntry({ path: 'dir', isDirectory: true, size: 0, compressedSize: 0 })),
    ).toBe('directory-not-allowed')
    expect(codeOf(() => guard.addEntry(file('dir/nested.txt', 1)))).toBe('directory-not-allowed')
  })

  it('does not count a refused entry', () => {
    const guard = new ArchiveLimitGuard(
      resolveArchiveExtractLimits({ maxEntries: 1, maxEntryUncompressedBytes: 10 }),
    )
    expect(codeOf(() => guard.addEntry(file('big', 11)))).toBe('entry-too-large')
    expect(codeOf(() => guard.addEntry(file('ok', 10)))).toBeUndefined()
  })
})
