/**
 * Tests for the ZIP provider: writing, reading, round trips, other tools' archives, and the
 * bond through `@molecule/api-archive`.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import {
  ArchiveError,
  BOND_TYPE,
  createArchive,
  extractArchive,
  listArchive,
  setProvider,
} from '@molecule/api-archive'
import { unbond } from '@molecule/api-bond'

import { create, DEFAULT_COMPRESSION_LEVEL, extract, list, provider } from '../index.js'
import {
  INFOZIP_STDIN_ZIP,
  INFOZIP_ZIP,
  INFOZIP_ZIP64_ZIP,
  PYTHON_STREAMED_ZIP,
  PYTHON_ZIP,
} from './fixtures.js'
import { findSignature } from './raw-zip.js'

const text = (data: Uint8Array): string => new TextDecoder().decode(data)
const view = (archive: Uint8Array): Buffer =>
  Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)

/** The central directory headers of an archive this provider wrote (no comments, no ZIP64). */
const centralHeaders = (archive: Uint8Array) => {
  const buffer = view(archive)
  const end = buffer.length - 22 - buffer.readUInt16LE(buffer.length - 2)
  const count = buffer.readUInt16LE(end + 10)
  let at = buffer.readUInt32LE(end + 16)
  const headers = []
  for (let index = 0; index < count; index += 1) {
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    headers.push({
      versionMadeBy: buffer.readUInt16LE(at + 4),
      versionNeeded: buffer.readUInt16LE(at + 6),
      flags: buffer.readUInt16LE(at + 8),
      method: buffer.readUInt16LE(at + 10),
      dosTime: buffer.readUInt16LE(at + 12),
      dosDate: buffer.readUInt16LE(at + 14),
      externalAttributes: buffer.readUInt32LE(at + 38),
      name: buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
      extra: buffer.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength),
    })
    at += 46 + nameLength + extraLength + buffer.readUInt16LE(at + 32)
  }
  return headers
}

const expectArchiveError = async (promise: Promise<unknown>, code: string): Promise<void> => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ArchiveError)
  expect((error as ArchiveError).code).toBe(code)
}

describe('provider', () => {
  it('describes ZIP', () => {
    expect(provider.name).toBe('zip')
    expect(provider.contentType).toBe('application/zip')
    expect(provider.extension).toBe('zip')
    expect(provider.create).toBe(create)
    expect(provider.list).toBe(list)
    expect(provider.extract).toBe(extract)
  })

  describe('bonded to @molecule/api-archive', () => {
    afterEach(() => {
      unbond(BOND_TYPE)
    })

    it('creates, lists and extracts through the core convenience functions', async () => {
      setProvider(provider)
      const zip = await createArchive([
        { path: 'export/users.csv', data: 'id,name\n1,Ada\n' },
        { path: 'export/empty/', data: '' },
      ])
      expect(await listArchive(zip)).toEqual([
        { path: 'export/users.csv', size: 14, compressedSize: 14, isDirectory: false },
        { path: 'export/empty', size: 0, compressedSize: 0, isDirectory: true },
      ])
      const entries = await extractArchive(zip)
      expect(text(entries[0].data)).toBe('id,name\n1,Ada\n')
      expect(entries[1].data).toEqual(Buffer.alloc(0))
    })

    it('surfaces the provider refusals as tagged ArchiveErrors', async () => {
      setProvider(provider)
      await expectArchiveError(createArchive([{ path: '../x', data: '' }]), 'unsafe-path')
      await expectArchiveError(extractArchive(new Uint8Array(10)), 'corrupt')
    })
  })
})

describe('create and extract round trip', () => {
  const modifiedAt = new Date(Date.UTC(2025, 6, 14, 9, 30, 12))
  const binary = new Uint8Array(512).map((_value, index) => (index * 7) & 0xff)

  it('round-trips files, binary data, directories and timestamps in order', async () => {
    const archive = await create([
      { path: 'readme.md', data: '# Title\n'.repeat(50), modifiedAt },
      { path: 'bin/data.bin', data: binary },
      { path: 'empty-dir/', data: '' },
      { path: 'nested/deeper/file.txt', data: 'deep', modifiedAt },
      { path: 'empty.txt', data: '' },
    ])
    const entries = await extract(archive)
    expect(entries.map((entry) => entry.path)).toEqual([
      'readme.md',
      'bin/data.bin',
      'empty-dir',
      'nested/deeper/file.txt',
      'empty.txt',
    ])
    expect(text(entries[0].data)).toBe('# Title\n'.repeat(50))
    expect(entries[0].size).toBe(400)
    expect(entries[0].compressedSize).toBeLessThan(400)
    expect(entries[0].modifiedAt).toEqual(modifiedAt)
    expect(entries[1].data).toEqual(Buffer.from(binary))
    expect(entries.every((entry) => Buffer.isBuffer(entry.data))).toBe(true)
    expect(entries[2]).toEqual({
      path: 'empty-dir',
      data: Buffer.alloc(0),
      size: 0,
      compressedSize: 0,
      isDirectory: true,
    })
    expect(entries[3].modifiedAt).toEqual(modifiedAt)
    expect(entries[4].data).toEqual(Buffer.alloc(0))
    expect(entries[4].modifiedAt).toBeUndefined()
  })

  it('lists the same entries without their data', async () => {
    const archive = await create([
      { path: 'a.txt', data: 'aaaa'.repeat(100), modifiedAt },
      { path: 'b/', data: '' },
    ])
    const listed = await list(archive)
    expect(listed).toEqual([
      {
        path: 'a.txt',
        size: 400,
        compressedSize: expect.any(Number),
        modifiedAt,
        isDirectory: false,
      },
      { path: 'b', size: 0, compressedSize: 0, isDirectory: true },
    ])
    expect(listed[0]).not.toHaveProperty('data')
  })

  it('normalizes paths on create', async () => {
    const archive = await create([{ path: './a//b/./c.txt', data: 'x' }])
    expect(centralHeaders(archive)[0].name).toBe('a/b/c.txt')
    expect((await list(archive))[0].path).toBe('a/b/c.txt')
  })

  it('round-trips non-ASCII names with the UTF-8 flag set', async () => {
    const name = `${String.fromCodePoint(0x65e5, 0x672c)}/${String.fromCodePoint(0x1f600)}-caf${String.fromCodePoint(0xe9)}.txt`
    const archive = await create([{ path: name, data: 'x' }])
    const [header] = centralHeaders(archive)
    expect(header.flags & 0x0800).toBe(0x0800)
    expect(header.name).toBe(name)
    expect((await extract(archive))[0].path).toBe(name)
  })

  it('writes Unix modes, version made by Unix 6.3, and the extended timestamp', async () => {
    const archive = await create([
      { path: 'f.txt', data: 'x', modifiedAt },
      { path: 'd/', data: '' },
    ])
    const [file, directory] = centralHeaders(archive)
    expect(file.versionMadeBy).toBe(0x033f)
    expect(file.externalAttributes >>> 16).toBe(0o100644)
    expect(directory.externalAttributes >>> 16).toBe(0o040755)
    expect(directory.externalAttributes & 0x10).toBe(0x10)
    expect(directory.name).toBe('d/')
    expect(file.extra.readUInt16LE(0)).toBe(0x5455)
    expect(file.extra.readInt32LE(5)).toBe(modifiedAt.getTime() / 1000)
    expect(directory.extra.length).toBe(0)
    // No modifiedAt: the valid MS-DOS date 1980-01-01 00:00, never all-zero fields.
    expect([directory.dosDate, directory.dosTime]).toEqual([0x0021, 0])
  })

  it('stores when compress is false, at level 0, or when DEFLATE would not shrink the data', async () => {
    const compressible = 'z'.repeat(1000)
    const random = randomBytes(1000)
    const archive = await create([
      { path: 'deflated.txt', data: compressible },
      { path: 'flagged.txt', data: compressible, compress: false },
      { path: 'random.bin', data: random },
    ])
    expect(centralHeaders(archive).map((header) => header.method)).toEqual([8, 0, 0])
    expect(centralHeaders(archive).map((header) => header.versionNeeded)).toEqual([20, 10, 10])
    const levelZero = await create([{ path: 'a.txt', data: compressible }], { level: 0 })
    expect(centralHeaders(levelZero)[0].method).toBe(0)
    const entries = await extract(archive)
    expect(text(entries[1].data)).toBe(compressible)
    expect(Buffer.from(entries[2].data)).toEqual(random)
  })

  it('compresses smaller at level 9 than at level 1', async () => {
    const data = Array.from({ length: 2000 }, (_value, index) => `line ${index % 97}\n`).join('')
    const fast = await create([{ path: 'a', data }], { level: 1 })
    const best = await create([{ path: 'a', data }], { level: 9 })
    expect(best.length).toBeLessThan(fast.length)
    expect(text((await extract(best))[0].data)).toBe(data)
    expect(DEFAULT_COMPRESSION_LEVEL).toBe(6)
  })

  it('writes the archive comment', async () => {
    const archive = await create([{ path: 'a', data: 'x' }], { comment: 'Monthly report' })
    expect(view(archive).subarray(-14).toString('utf8')).toBe('Monthly report')
    expect((await extract(archive))[0].path).toBe('a')
  })

  it('writes and reads an empty archive', async () => {
    const archive = await create([])
    expect(archive.length).toBe(22)
    expect(await list(archive)).toEqual([])
    expect(await extract(archive)).toEqual([])
  })

  it('is deterministic for the same input', async () => {
    const entries = [
      { path: 'a.txt', data: 'hello '.repeat(30), modifiedAt },
      { path: 'b.bin', data: binary },
    ]
    expect(Buffer.from(await create(entries))).toEqual(Buffer.from(await create(entries)))
  })

  it('returns entry data that does not alias the archive', async () => {
    const archive = await create([{ path: 'a.txt', data: 'stored', compress: false }])
    const [entry] = await extract(archive)
    const at = findSignature(archive, 0x04034b50) + 30 + 'a.txt'.length
    archive[at] = 0x58
    expect(text(entry.data)).toBe('stored')
  })

  it('accepts a Buffer as the archive and as entry data', async () => {
    const archive = await create([{ path: 'a', data: Buffer.from('buffer data') }])
    const [entry] = await extract(Buffer.from(archive))
    expect(text(entry.data)).toBe('buffer data')
  })

  it('reads an archive at a non-zero offset inside a larger buffer', async () => {
    const archive = await create([{ path: 'a', data: 'offset' }])
    const padded = new Uint8Array(archive.length + 64)
    padded.set(archive, 32)
    const [entry] = await extract(padded.subarray(32, 32 + archive.length))
    expect(text(entry.data)).toBe('offset')
  })
})

describe('create input validation', () => {
  it.each([-1, 10, 1.5, Number.NaN])('refuses level %s', async (level) => {
    await expect(create([], { level })).rejects.toThrow(RangeError)
  })

  it('refuses a comment over 65535 bytes', async () => {
    await expect(create([], { comment: 'x'.repeat(65_536) })).rejects.toThrow(RangeError)
    await expect(create([], { comment: 'x'.repeat(65_535) })).resolves.toHaveLength(22 + 65_535)
  })

  it('refuses a comment containing the end record signature', async () => {
    await expect(create([], { comment: 'look: PK\u0005\u0006 here' })).rejects.toThrow(RangeError)
  })

  it('refuses values of the wrong type', async () => {
    await expect(create('nope' as never)).rejects.toThrow(TypeError)
    await expect(create([null as never])).rejects.toThrow(TypeError)
    await expect(create([{ path: 42 as never, data: '' }])).rejects.toThrow(TypeError)
    await expect(create([{ path: 'a', data: 42 as never }])).rejects.toThrow(TypeError)
    await expect(create([{ path: 'a', data: '', modifiedAt: '2024' as never }])).rejects.toThrow(
      TypeError,
    )
    await expect(create([{ path: 'a', data: '', compress: 'yes' as never }])).rejects.toThrow(
      TypeError,
    )
    await expect(create([], { comment: 5 as never })).rejects.toThrow(TypeError)
  })

  it('refuses an invalid date', async () => {
    await expectArchiveError(
      create([{ path: 'a', data: '', modifiedAt: new Date('not a date') }]),
      'invalid-entry',
    )
  })

  it('refuses a directory entry with contents', async () => {
    await expectArchiveError(create([{ path: 'dir/', data: 'x' }]), 'invalid-entry')
  })

  it('refuses a path longer than 65535 bytes', async () => {
    await expectArchiveError(create([{ path: 'a'.repeat(65_536), data: '' }]), 'invalid-entry')
  })

  it('refuses 65535 or more entries (that needs ZIP64)', async () => {
    const entries = Array.from({ length: 65_535 }, (_value, index) => ({
      path: `f${index}`,
      data: '',
    }))
    await expectArchiveError(create(entries), 'unsupported')
  })
})

describe('archives written by other tools', () => {
  it('reads Python zipfile output: DEFLATE, STORE, a directory, a UTF-8 name', async () => {
    const entries = await extract(PYTHON_ZIP)
    const when = new Date(2024, 4, 6, 7, 8, 10)
    expect(entries.map((entry) => [entry.path, entry.isDirectory])).toEqual([
      ['hello.txt', false],
      ['docs', true],
      ['docs/stored.bin', false],
      [`caf${String.fromCodePoint(0xe9)}/na${String.fromCodePoint(0xef)}ve.txt`, false],
    ])
    expect(text(entries[0].data)).toBe('Hello, world! '.repeat(20))
    expect(entries[0].modifiedAt).toEqual(when)
    expect(entries[2].data).toEqual(Buffer.from(new Uint8Array(256).map((_value, index) => index)))
    expect(text(entries[3].data)).toBe('unicode name')
  })

  it('reads Python streamed output with data descriptors and a ZIP64 local extra', async () => {
    const entries = await extract(PYTHON_STREAMED_ZIP)
    expect(entries.map((entry) => entry.path)).toEqual(['streamed.txt', 'zip64.txt'])
    expect(text(entries[0].data)).toBe('streamed data '.repeat(10))
    expect(text(entries[1].data)).toBe('forced zip64 '.repeat(10))
  })

  it('reads Info-ZIP output and prefers its UTC extended timestamp', async () => {
    const entries = await extract(INFOZIP_ZIP)
    const when = new Date(Date.UTC(2022, 2, 4, 5, 6, 8))
    expect(entries.map((entry) => [entry.path, entry.isDirectory])).toEqual([
      ['d', true],
      ['d/a.txt', false],
    ])
    expect(text(entries[1].data)).toBe('Info-ZIP file content\n'.repeat(5))
    expect(entries[0].modifiedAt).toEqual(when)
    expect(entries[1].modifiedAt).toEqual(when)
  })

  it('reads Info-ZIP stdin output (ZIP64 local sizes, unused ZIP64 end record)', async () => {
    const [entry] = await extract(INFOZIP_STDIN_ZIP)
    expect(entry.path).toBe('-')
    expect(text(entry.data)).toBe('streamed from stdin')
  })

  it('reads Info-ZIP forced ZIP64 output (ZIP64 central sizes and end record)', async () => {
    const [entry] = await extract(INFOZIP_ZIP64_ZIP)
    expect(entry.path).toBe('d/a.txt')
    expect(entry.size).toBe(110)
    expect(text(entry.data)).toBe('Info-ZIP file content\n'.repeat(5))
  })
})

const hasPython =
  spawnSync('python3', ['-I', '-c', 'import zipfile'], { stdio: 'ignore' }).status === 0

describe.skipIf(!hasPython)('archives this provider writes, read by Python zipfile', () => {
  it('passes testzip() and reads back every name, flag, timestamp and byte', async () => {
    const modifiedAt = new Date(2024, 1, 29, 13, 14, 16)
    const archive = await create(
      [
        { path: 'docs/readme.txt', data: 'hello zip '.repeat(40), modifiedAt },
        { path: 'docs/raw.bin', data: new Uint8Array([0, 1, 2, 250, 255]), compress: false },
        { path: 'empty/', data: '' },
        { path: `caf${String.fromCodePoint(0xe9)}.txt`, data: 'utf8 name' },
      ],
      { comment: 'interop' },
    )
    const script = [
      'import io, json, sys, zipfile',
      'z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
      'print(json.dumps({"bad": z.testzip(), "comment": z.comment.decode(), "entries": [',
      '  {"name": i.filename, "flags": i.flag_bits, "method": i.compress_type,',
      '   "date": list(i.date_time), "dir": i.is_dir(), "data": z.read(i).hex()}',
      '  for i in z.infolist()]}))',
    ].join('\n')
    const result = spawnSync('python3', ['-I', '-c', script], { input: archive })
    expect(result.stderr.toString()).toBe('')
    const parsed = JSON.parse(result.stdout.toString()) as {
      bad: string | null
      comment: string
      entries: {
        name: string
        flags: number
        method: number
        date: number[]
        dir: boolean
        data: string
      }[]
    }
    expect(parsed.bad).toBeNull()
    expect(parsed.comment).toBe('interop')
    expect(parsed.entries.map((entry) => [entry.name, entry.method, entry.dir])).toEqual([
      ['docs/readme.txt', 8, false],
      ['docs/raw.bin', 0, false],
      ['empty/', 0, true],
      [`caf${String.fromCodePoint(0xe9)}.txt`, 0, false],
    ])
    expect(parsed.entries.every((entry) => (entry.flags & 0x0800) !== 0)).toBe(true)
    expect(parsed.entries[0].date).toEqual([2024, 2, 29, 13, 14, 16])
    expect(Buffer.from(parsed.entries[0].data, 'hex').toString()).toBe('hello zip '.repeat(40))
    expect(parsed.entries[1].data).toBe('000102faff')
    expect(parsed.entries[1].date).toEqual([1980, 1, 1, 0, 0, 0])
    expect(Buffer.from(parsed.entries[3].data, 'hex').toString()).toBe('utf8 name')
  })
})

describe('input validation on read', () => {
  it('throws a TypeError for an archive that is not a Uint8Array', async () => {
    await expect(extract('PK' as never)).rejects.toThrow(TypeError)
    await expect(list(new ArrayBuffer(22) as never)).rejects.toThrow(TypeError)
  })

  it('throws a RangeError for an invalid limit', async () => {
    const archive = await create([])
    await expect(extract(archive, { maxEntries: -1 })).rejects.toThrow(RangeError)
    await expect(list(archive, { maxCompressionRatio: 0 })).rejects.toThrow(RangeError)
  })
})
