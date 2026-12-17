/**
 * Security regression tests for the ZIP provider: one test (or more) per attack vector —
 * Zip Slip on create and on extract, Zip Bomb limits and the decompression cap, CRC-32
 * verification, and the structural ambiguities an attacker uses to smuggle entries past a
 * validator.
 *
 * @module
 */

import type * as Zlib from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof Zlib>()
  return { ...actual, inflateRaw: vi.fn(actual.inflateRaw) }
})

import { deflateRawSync, inflateRaw } from 'node:zlib'

import {
  ARCHIVE_RATIO_GRACE_BYTES,
  ArchiveError,
  type ArchiveExtractOptions,
} from '@molecule/api-archive'

import { create, extract, list } from '../index.js'
import { INFOZIP_SYMLINK_ZIP } from './fixtures.js'
import {
  buildRawZip,
  findSignature,
  localRecord,
  type RawEntry,
  SYMLINK_ATTRIBUTES,
} from './raw-zip.js'

const MIB = 1024 * 1024

/** Rejection of `promise`, which must be an ArchiveError with `code`. */
const refusal = async (promise: Promise<unknown>, code: string): Promise<ArchiveError> => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ArchiveError)
  expect((error as ArchiveError).code).toBe(code)
  return error as ArchiveError
}

/** Expects both `list()` and `extract()` to refuse `archive` with `code`. */
const expectRefused = async (
  archive: Uint8Array,
  code: string,
  options?: ArchiveExtractOptions,
): Promise<ArchiveError> => {
  await refusal(list(archive, options), code)
  return refusal(extract(archive, options), code)
}

const file = (
  name: string | Uint8Array,
  data: string | Uint8Array = 'x',
  overrides: Partial<RawEntry> = {},
): RawEntry => ({
  name,
  data,
  ...overrides,
})

afterEach(() => {
  vi.mocked(inflateRaw).mockClear()
})

describe('Zip Slip on create', () => {
  it.each([
    ['an absolute POSIX path', '/etc/passwd'],
    ['a UNC path with forward slashes', '//server/share/x'],
    ['a Windows drive path', 'C:\\Windows\\win.ini'],
    ['a Windows drive path with forward slashes', 'C:/Windows/win.ini'],
    ['a drive-relative path', 'c:evil.txt'],
    ['a UNC path', '\\\\server\\share\\x'],
    ['a backslash separator', 'dir\\file.txt'],
    ['a leading traversal', '../escape.txt'],
    ['a nested traversal', 'a/b/../../../escape.txt'],
    ['a trailing traversal', 'a/..'],
    ['a dots-and-spaces segment', 'a/.. /b'],
    ['a NUL byte', `ok.txt${String.fromCharCode(0)}.exe`],
    ['a control character', `a${String.fromCharCode(0x0a)}b`],
    ['a lone surrogate', `a${String.fromCharCode(0xd800)}`],
    ['an empty path', ''],
  ])('refuses %s', async (_label, path) => {
    const error = await refusal(create([{ path, data: '' }]), 'unsafe-path')
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe('archive.error.unsafePath')
  })

  it.each([
    ['the same path twice', 'a/b.txt', 'a/b.txt'],
    ['paths differing only in case', 'Report.TXT', 'report.txt'],
    ['paths equal after normalization', 'a/b.txt', './a//b.txt'],
    ['a file where a folder is', 'a/b.txt', 'a'],
    ['a folder entry where a file is', 'a', 'a/'],
    ['a file under a file', 'a', 'a/b'],
  ])('refuses %s', async (_label, first, second) => {
    await refusal(
      create([
        { path: first, data: first.endsWith('/') ? '' : 'x' },
        { path: second, data: second.endsWith('/') ? '' : 'x' },
      ]),
      'duplicate-path',
    )
  })

  it('refuses composed and decomposed forms of the same name', async () => {
    await refusal(
      create([
        { path: `caf${String.fromCodePoint(0xe9)}`, data: '' },
        { path: `cafe${String.fromCodePoint(0x301)}`, data: '' },
      ]),
      'duplicate-path',
    )
  })
})

describe('Zip Slip on extract', () => {
  it.each([
    ['an absolute POSIX path', '/etc/passwd'],
    ['a deep absolute path', '/var/www/html/shell.php'],
    ['a Windows drive path', 'C:\\Windows\\System32\\evil.dll'],
    ['a Windows drive path with forward slashes', 'C:/evil.dll'],
    ['a UNC path', '\\\\attacker\\share\\evil'],
    ['a backslash traversal', '..\\..\\evil.sh'],
    ['a backslash inside a name', 'dir\\file.txt'],
    ['a leading traversal', '../evil.sh'],
    ['a deep traversal', '../../../../../../tmp/evil.sh'],
    ['a traversal after a folder', 'safe/../../evil.sh'],
    ['a trailing traversal folder', 'a/../'],
    ['a dots-only segment', '.../evil.sh'],
    ['a NUL byte', `evil.sh${String.fromCharCode(0)}.txt`],
    ['a carriage return', `a${String.fromCharCode(0x0d)}b`],
    ['an escape sequence', `a${String.fromCharCode(0x1b)}[2Jb`],
    ['an empty name', ''],
    ['a name that is only a slash', '/'],
  ])('refuses %s', async (_label, name) => {
    const error = await expectRefused(buildRawZip([file(name)]), 'unsafe-path')
    expect(error.entryPath).toBe(name)
  })

  it('refuses a traversal name stored as CP437 bytes without the UTF-8 flag', async () => {
    const name = new Uint8Array([0x82, 0x2f, 0x2e, 0x2e, 0x2f, 0x78]) // e-acute/../x
    await expectRefused(buildRawZip([file(name, 'x', { flags: 0 })]), 'unsafe-path')
  })

  it('refuses a name with invalid UTF-8 when the UTF-8 flag is set', async () => {
    await expectRefused(buildRawZip([file(new Uint8Array([0x61, 0xc0, 0xaf, 0x62]))]), 'corrupt')
  })

  it('never decodes an overlong UTF-8 "/" as a separator (without the flag it is CP437 text)', async () => {
    // 0xC0 0xAF is an overlong "/" that lenient decoders turn into a separator: "..<sep>x".
    const entries = await extract(
      buildRawZip([file(new Uint8Array([0x2e, 0x2e, 0xc0, 0xaf, 0x78]), 'x', { flags: 0 })]),
    )
    expect(entries[0].path).toBe(`..${String.fromCodePoint(0x2514, 0xbb)}x`)
    expect(entries[0].path).not.toContain('/')
  })

  it('refuses a POSIX symlink in the external attributes', async () => {
    const archive = buildRawZip([
      file('link', '/etc/passwd', { externalAttributes: SYMLINK_ATTRIBUTES }),
    ])
    const error = await expectRefused(archive, 'unsafe-entry-type')
    expect(error.entryPath).toBe('link')
    expect(error.message).toMatch(/symbolic link/)
  })

  it('refuses the symlink Info-ZIP writes with zip -y', async () => {
    await expectRefused(INFOZIP_SYMLINK_ZIP, 'unsafe-entry-type')
  })

  it('refuses a symlink whose name looks like a folder', async () => {
    await expectRefused(
      buildRawZip([file('dir/', '', { externalAttributes: SYMLINK_ATTRIBUTES })]),
      'unsafe-entry-type',
    )
  })

  it('refuses a symlink followed by a file written through it', async () => {
    await expectRefused(
      buildRawZip([
        file('escape', '../../etc', { externalAttributes: SYMLINK_ATTRIBUTES }),
        file('escape/cron.d/job', '* * * * * evil'),
      ]),
      'unsafe-entry-type',
    )
  })

  it.each([
    ['a character device', 0o020644],
    ['a block device', 0o060644],
    ['a socket', 0o140644],
  ])('refuses %s', async (_label, mode) => {
    await expectRefused(
      buildRawZip([file('special', '', { externalAttributes: mode * 0x10000 })]),
      'unsafe-entry-type',
    )
  })

  it('reads a FIFO entry (Info-ZIP records data piped through stdin this way) as a file', async () => {
    const [entry] = await extract(
      buildRawZip([file('dump.sql', 'SELECT 1;', { externalAttributes: 0o010600 * 0x10000 })]),
    )
    expect(entry.isDirectory).toBe(false)
    expect(new TextDecoder().decode(entry.data)).toBe('SELECT 1;')
  })

  it.each([
    ['the same name twice', 'a.txt', 'a.txt'],
    ['names differing only in case', 'README.md', 'readme.md'],
    ['names equal after normalization', 'a/b.txt', 'a//./b.txt'],
    ['a file where a folder is', 'a/b.txt', 'a'],
    ['a folder entry where a file is', 'a', 'a/'],
    ['a file under a file', 'a', 'a/b'],
  ])('refuses %s', async (_label, first, second) => {
    await expectRefused(
      buildRawZip([
        file(first, first.endsWith('/') ? '' : 'one'),
        file(second, second.endsWith('/') ? '' : 'two'),
      ]),
      'duplicate-path',
    )
  })

  it('refuses composed and decomposed forms of the same name', async () => {
    await expectRefused(
      buildRawZip([
        file(`caf${String.fromCodePoint(0xe9)}.txt`),
        file(`cafe${String.fromCodePoint(0x301)}.txt`),
      ]),
      'duplicate-path',
    )
  })

  it('normalizes harmless forms instead of refusing them', async () => {
    const entries = await extract(buildRawZip([file('./a//b.txt', 'ok')]))
    expect(entries[0].path).toBe('a/b.txt')
  })

  it('accepts a deep but valid path quickly (no quadratic work)', async () => {
    const name = Array.from({ length: 30_000 }, () => 'a').join('/')
    const started = performance.now()
    const [entry] = await list(buildRawZip([file(name)]))
    expect(entry.path).toBe(name)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe('Zip Bomb limits', () => {
  it('refuses more entries than maxEntries (default 1000) from the declared count', async () => {
    const entries = Array.from({ length: 1001 }, (_value, index) => file(`f${index}`, ''))
    const error = await expectRefused(buildRawZip(entries), 'too-many-entries')
    expect(error.statusCode).toBe(413)
    await expect(list(buildRawZip(entries.slice(0, 1000)))).resolves.toHaveLength(1000)
  })

  it('refuses a declared entry count over the limit before reading any entry', async () => {
    const archive = buildRawZip([file('a')], {
      entryCount: 5000,
      centralSize: 5000 * 46,
    })
    await expectRefused(archive, 'too-many-entries')
  })

  it('applies a custom maxEntries', async () => {
    await expectRefused(buildRawZip([file('a'), file('b'), file('c')]), 'too-many-entries', {
      maxEntries: 2,
    })
  })

  it('refuses an entry over maxEntryUncompressedBytes (default 50 MiB) from its declared size', async () => {
    // Declares 51 MiB but stores 1 byte: refused before any decompression.
    const archive = buildRawZip([file('big.bin', 'x', { size: 51 * MIB })])
    const error = await expectRefused(archive, 'entry-too-large')
    expect(error.entryPath).toBe('big.bin')
    expect(inflateRaw).not.toHaveBeenCalled()
  })

  it('applies a custom maxEntryUncompressedBytes to real data', async () => {
    const archive = await create([{ path: 'a.txt', data: 'y'.repeat(2000) }])
    await expectRefused(archive, 'entry-too-large', { maxEntryUncompressedBytes: 1999 })
    await expect(extract(archive, { maxEntryUncompressedBytes: 2000 })).resolves.toHaveLength(1)
  })

  it('refuses entries whose sizes add up past maxTotalUncompressedBytes (default 200 MiB)', async () => {
    // Five 45 MiB entries, each under the 50 MiB entry limit; the fifth takes the total past
    // 200 MiB. The ratio limit is raised so it does not refuse them first.
    const entries = Array.from({ length: 5 }, (_value, index) =>
      file(`part${index}.bin`, 'x', { size: 45 * MIB }),
    )
    const error = await expectRefused(buildRawZip(entries), 'archive-too-large', {
      maxCompressionRatio: 1e12,
    })
    expect(error.entryPath).toBe('part4.bin')
    expect(inflateRaw).not.toHaveBeenCalled()
  })

  it('applies a custom maxTotalUncompressedBytes', async () => {
    const archive = await create([
      { path: 'a', data: 'a'.repeat(600) },
      { path: 'b', data: 'b'.repeat(600) },
    ])
    await expectRefused(archive, 'archive-too-large', { maxTotalUncompressedBytes: 1000 })
  })

  it('refuses an entry past maxCompressionRatio (default 100)', async () => {
    const zeros = new Uint8Array(2 * MIB)
    const archive = buildRawZip([file('zeros.bin', zeros, { method: 8 })])
    const compressedSize = deflateRawSync(zeros).length
    expect(zeros.length / compressedSize).toBeGreaterThan(100)
    const error = await expectRefused(archive, 'compression-ratio-exceeded')
    expect(error.statusCode).toBe(413)
    expect(inflateRaw).not.toHaveBeenCalled()
  })

  it('accepts that entry when the route raises maxCompressionRatio', async () => {
    const zeros = new Uint8Array(2 * MIB)
    const archive = buildRawZip([file('zeros.bin', zeros, { method: 8 })])
    const [entry] = await extract(archive, { maxCompressionRatio: 10_000 })
    expect(Buffer.from(zeros).equals(entry.data)).toBe(true)
  })

  it('exempts small, highly repetitive entries from the ratio limit', async () => {
    const small = new Uint8Array(ARCHIVE_RATIO_GRACE_BYTES)
    const [entry] = await extract(buildRawZip([file('blank.csv', small, { method: 8 })]))
    expect(entry.size).toBe(ARCHIVE_RATIO_GRACE_BYTES)
  })

  it('caps inflation at the declared size, so a forged small size cannot exhaust memory', async () => {
    const zeros = new Uint8Array(5 * MIB)
    const stored = deflateRawSync(zeros)
    // Claims 4096 bytes (ratio well under 100) but inflates to 5 MiB.
    const archive = buildRawZip([file('forged.bin', zeros, { method: 8, stored, size: 4096 })])
    await expect(list(archive)).resolves.toHaveLength(1)
    const error = await refusal(extract(archive), 'size-mismatch')
    expect(error.message).toMatch(/more than the 4096 bytes it declares/)
    expect(inflateRaw).toHaveBeenCalledTimes(1)
    expect(vi.mocked(inflateRaw).mock.calls[0][1]).toMatchObject({ maxOutputLength: 4096 })
  })

  it('caps inflation of an entry declaring zero bytes at one byte', async () => {
    const archive = buildRawZip([file('zero.bin', 'not empty', { method: 8, size: 0, crc: 0 })])
    await refusal(extract(archive), 'size-mismatch')
    expect(vi.mocked(inflateRaw).mock.calls[0][1]).toMatchObject({ maxOutputLength: 1 })
  })

  it('refuses an entry that inflates to fewer bytes than it declares', async () => {
    await refusal(
      extract(buildRawZip([file('short.txt', 'short', { method: 8, size: 50 })])),
      'size-mismatch',
    )
  })

  it('refuses a STORE entry whose stored size differs from its declared size', async () => {
    await refusal(
      extract(buildRawZip([file('stored.txt', 'abcdef', { size: 3 })])),
      'size-mismatch',
    )
  })

  it("refuses overlapping entries (one entry hidden inside another one's data)", async () => {
    const inner = file('inner.txt', 'inner data')
    const innerRecord = localRecord(inner)
    const outer = file('outer.bin', innerRecord)
    const archive = buildRawZip([
      outer,
      { ...inner, centralOnly: true, localOffset: 30 + 'outer.bin'.length },
    ])
    const error = await expectRefused(archive, 'corrupt')
    expect(error.message).toMatch(/share stored data/)
  })

  it('refuses two central entries of the same name sharing one local header', async () => {
    const shared = file('same.txt', 'payload '.repeat(100), { method: 8 })
    const archive = buildRawZip([shared, { ...shared, centralOnly: true, localOffset: 0 }])
    await expectRefused(archive, 'duplicate-path')
  })

  it('refuses central entries of different names sharing one local header', async () => {
    const shared = file('same.txt', 'payload '.repeat(100), { method: 8 })
    const archive = buildRawZip([
      shared,
      { ...shared, name: 'other.txt', centralOnly: true, localOffset: 0 },
    ])
    await expectRefused(archive, 'corrupt')
  })

  it('refuses directories and nested paths when allowDirectories is false', async () => {
    await expectRefused(buildRawZip([file('dir/', '')]), 'directory-not-allowed', {
      allowDirectories: false,
    })
    await expectRefused(buildRawZip([file('dir/file.txt')]), 'directory-not-allowed', {
      allowDirectories: false,
    })
    await expect(
      extract(buildRawZip([file('flat.txt')]), { allowDirectories: false }),
    ).resolves.toHaveLength(1)
  })
})

describe('CRC-32 verification', () => {
  it('refuses STORE data altered after the CRC was written', async () => {
    const archive = await create([{ path: 'a.txt', data: 'original', compress: false }])
    archive[findSignature(archive, 0x04034b50) + 30 + 'a.txt'.length] ^= 0x01
    const error = await refusal(extract(archive), 'crc-mismatch')
    expect(error.entryPath).toBe('a.txt')
    expect(error.statusCode).toBe(400)
    await expect(list(archive)).resolves.toHaveLength(1)
  })

  it('refuses DEFLATE data whose CRC does not match', async () => {
    await refusal(
      extract(buildRawZip([file('a.txt', 'hello '.repeat(50), { method: 8, crc: 0x12345678 })])),
      'crc-mismatch',
    )
  })

  it('refuses a STORE entry whose CRC does not match', async () => {
    await refusal(
      extract(buildRawZip([file('a.txt', 'data', { crc: 0xdeadbeef })])),
      'crc-mismatch',
    )
  })

  it('refuses a local header CRC that disagrees with the central directory', async () => {
    await expectRefused(
      buildRawZip([file('a.txt', 'data', { local: { crc: 0x01020304 } })]),
      'corrupt',
    )
  })
})

describe('structural ambiguity and corruption', () => {
  it.each([
    ['empty input', new Uint8Array(0)],
    ['too short', new Uint8Array(21)],
    ['not a ZIP', new TextEncoder().encode('This is a plain text file, not an archive at all.')],
  ])('refuses %s', async (_label, input) => {
    await expectRefused(input, 'corrupt')
  })

  it('refuses a truncated archive', async () => {
    const archive = await create([{ path: 'a.txt', data: 'hello' }])
    await expectRefused(archive.subarray(0, archive.length - 5), 'corrupt')
  })

  it('refuses bytes after the end record', async () => {
    const archive = buildRawZip([file('a')], { trailing: new Uint8Array([1, 2, 3]) })
    await expectRefused(archive, 'corrupt')
  })

  it('refuses a second end record hidden in the comment (two readings)', async () => {
    const fakeEnd = Buffer.alloc(22)
    fakeEnd.writeUInt32LE(0x06054b50, 0)
    const archive = buildRawZip([file('real.txt', 'real')], { comment: fakeEnd })
    const error = await expectRefused(archive, 'corrupt')
    expect(error.message).toMatch(/more than one end of central directory record/)
  })

  it('reads a comment that merely contains the signature bytes', async () => {
    const comment = Buffer.from('notes: PK\u0005\u0006 inside a comment', 'latin1')
    const entries = await extract(buildRawZip([file('real.txt', 'real')], { comment }))
    expect(entries.map((entry) => entry.path)).toEqual(['real.txt'])
  })

  it('refuses code before the first entry when offsets are not adjusted (raw self-extractor)', async () => {
    const stub = new TextEncoder().encode('MZ stub code')
    await expectRefused(Buffer.concat([stub, buildRawZip([file('a')])]), 'corrupt')
  })

  it('reads code before the first entry when every offset accounts for it', async () => {
    const archive = buildRawZip([file('a', 'after stub')], {
      leading: new TextEncoder().encode('MZ stub code'),
    })
    expect(new TextDecoder().decode((await extract(archive))[0].data)).toBe('after stub')
  })

  it('refuses a central directory with bytes beyond its entries', async () => {
    await expectRefused(buildRawZip([file('a')], { centralPadding: new Uint8Array(10) }), 'corrupt')
  })

  it('refuses a central directory that runs past the end record', async () => {
    await expectRefused(buildRawZip([file('a')], { centralSize: 9999 }), 'corrupt')
  })

  it('refuses a central entry whose local header is missing', async () => {
    await expectRefused(
      buildRawZip([file('a'), file('ghost', 'x', { centralOnly: true, localOffset: 3 })]),
      'corrupt',
    )
  })

  it('refuses a local header that names a different file than its central header', async () => {
    const error = await expectRefused(
      buildRawZip([file('innocent.txt', 'x', { local: { name: '../../evil.sh' } })]),
      'corrupt',
    )
    expect(error.message).toMatch(/names a different file/)
  })

  it('refuses a local header with a different compression method', async () => {
    await expectRefused(buildRawZip([file('a', 'x', { local: { method: 8 } })]), 'corrupt')
  })

  it('refuses a local header with different sizes', async () => {
    await expectRefused(
      buildRawZip([file('a', 'xyz', { local: { size: 99, compressedSize: 99 } })]),
      'corrupt',
    )
  })

  it('refuses entry data that runs into the central directory', async () => {
    await expectRefused(
      buildRawZip([
        file('a', 'xyz', {
          compressedSize: 500,
          size: 500,
          local: { size: 500, compressedSize: 500 },
        }),
      ]),
      'corrupt',
    )
  })

  it('refuses a corrupt DEFLATE stream', async () => {
    const stored = new Uint8Array([0xff, 0xff, 0xff, 0xff])
    await refusal(extract(buildRawZip([file('a', 'data', { method: 8, stored })])), 'corrupt')
  })

  it('refuses bytes hidden after the end of a DEFLATE stream', async () => {
    const data = 'hidden payload test '.repeat(5)
    const stored = Buffer.concat([deflateRawSync(Buffer.from(data)), Buffer.from('SMUGGLED')])
    const error = await refusal(
      extract(buildRawZip([file('a.txt', data, { method: 8, stored })])),
      'corrupt',
    )
    expect(error.message).toMatch(/extra bytes after its compressed data/)
  })

  it('refuses a folder entry that declares contents', async () => {
    await expectRefused(buildRawZip([file('dir/', 'contents')]), 'corrupt')
  })

  it('refuses a duplicated ZIP64 extra field', async () => {
    const zip64 = Buffer.alloc(12)
    zip64.writeUInt16LE(0x0001, 0)
    zip64.writeUInt16LE(8, 2)
    zip64.writeBigUInt64LE(1n, 4)
    await expectRefused(
      buildRawZip([file('a', 'x', { centralExtra: Buffer.concat([zip64, zip64]) })]),
      'corrupt',
    )
  })

  it('ignores a truncated trailing extra field record (padding)', async () => {
    const entries = await extract(
      buildRawZip([file('a', 'x', { centralExtra: new Uint8Array([0x99, 0x99, 0x10]) })]),
    )
    expect(entries).toHaveLength(1)
  })
})

describe('unsupported features', () => {
  it.each([
    ['traditional encryption (bit 0)', 0x0801],
    ['strong encryption (bit 6)', 0x0841],
    ['an encrypted central directory (bit 13)', 0x2800],
  ])('refuses %s', async (_label, flags) => {
    const error = await expectRefused(buildRawZip([file('a', 'x', { flags })]), 'unsupported')
    expect(error.statusCode).toBe(415)
  })

  it('refuses an encrypted local header even when the central header is clear', async () => {
    await expectRefused(buildRawZip([file('a', 'x', { local: { flags: 0x0801 } })]), 'unsupported')
  })

  it.each([
    ['BZIP2', 12],
    ['LZMA', 14],
    ['Deflate64', 9],
  ])('refuses compression method %s', async (_label, method) => {
    await expectRefused(buildRawZip([file('a', 'x', { method })]), 'unsupported')
  })

  it('refuses a split archive', async () => {
    await expectRefused(buildRawZip([file('a')], { disk: 1 }), 'unsupported')
    await expectRefused(buildRawZip([file('a', 'x', { diskStart: 2 })]), 'unsupported')
  })
})

describe('ZIP64', () => {
  it('reads ZIP64 sizes, offsets and end records', async () => {
    const archive = buildRawZip(
      [file('a.txt', 'alpha '.repeat(30), { method: 8 }), file('b/', ''), file('b/c.txt', 'gamma')],
      { zip64: true },
    )
    const entries = await extract(archive)
    expect(entries.map((entry) => [entry.path, entry.size])).toEqual([
      ['a.txt', 180],
      ['b', 0],
      ['b/c.txt', 5],
    ])
    expect(new TextDecoder().decode(entries[2].data)).toBe('gamma')
  })

  it('applies the limits to ZIP64 sizes', async () => {
    const archive = buildRawZip([file('huge', 'x', { size: 2 ** 40 })], { zip64: true })
    await expectRefused(archive, 'entry-too-large')
  })

  it('applies maxEntries to the ZIP64 entry count', async () => {
    const archive = buildRawZip([file('a')], { zip64: true, entryCount: 2 ** 40 })
    await expectRefused(archive, 'too-many-entries')
  })

  it('refuses a 64-bit size beyond the safe integer range', async () => {
    const archive = buildRawZip([file('huge', 'x', { size: 2 ** 60 })], { zip64: true })
    await expectRefused(archive, 'corrupt')
  })

  it('refuses a split ZIP64 archive', async () => {
    await expectRefused(buildRawZip([file('a')], { zip64: true, disk: 3 }), 'unsupported')
  })

  it('refuses an entry whose ZIP64 extra field is missing', async () => {
    const archive = buildRawZip([file('a', 'x', { size: 0xffffffff })])
    await expectRefused(archive, 'corrupt')
  })
})

describe('error tagging', () => {
  it('tags every refusal for the API error responder', async () => {
    const error = await refusal(extract(buildRawZip([file('../x')])), 'unsafe-path')
    expect(error.name).toBe('ArchiveError')
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe('archive.error.unsafePath')
    expect(error.message).toContain('"../x"')
  })
})
