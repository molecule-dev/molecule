import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { dumpToFile, restoreFromFile } from '../dump.js'

const dump = vi.hoisted(() => ({
  dumpToFile: vi.fn<typeof dumpToFile>(async () => 128),
  restoreFromFile: vi.fn<typeof restoreFromFile>(async () => undefined),
}))
const fsp = vi.hoisted(() => ({
  lstat: vi.fn(async () => ({ isFile: () => true })),
  mkdtemp: vi.fn(async () => '/tmp/work/turso-fixture'),
  readFile: vi.fn(async () => Buffer.alloc(128)),
  rm: vi.fn(async () => undefined),
}))

vi.mock('../dump.js', () => dump)
vi.mock('node:fs/promises', () => fsp)

const { createTursoExternalStateProvider, KIND } = await import('../provider.js')

const captureInput = (projectId = 'p1') => ({
  projectId,
  workDir: '/tmp/work',
})

beforeEach(() => {
  vi.resetAllMocks()
  dump.dumpToFile.mockResolvedValue(128)
  dump.restoreFromFile.mockResolvedValue(undefined)
  fsp.lstat.mockResolvedValue({ isFile: () => true })
  fsp.mkdtemp.mockResolvedValue('/tmp/work/turso-fixture')
  fsp.readFile.mockResolvedValue(Buffer.alloc(128))
  fsp.rm.mockResolvedValue(undefined)
})

describe('capture', () => {
  it('exports each declared database and records a part for it', async () => {
    const provider = createTursoExternalStateProvider({
      databaseNames: () => ['mol-a', 'mol-b'],
    })

    const result = await provider.capture(captureInput() as never)

    expect(result.parts).toHaveLength(2)
    expect(result.records).toHaveLength(2)
    expect(result.records[0]).toMatchObject({
      kind: KIND,
      id: 'mol-a',
      part: 'database/turso/mol-a.sql',
    })
    expect(result.parts[0]).toMatchObject({
      path: 'database/turso/mol-a.sql',
      kind: 'database',
      meta: { engine: KIND, source: 'mol-a' },
    })
  })

  it('invokes turso db shell <name> .dump with configured path, extra args, and env', async () => {
    const provider = createTursoExternalStateProvider({
      databaseNames: () => ['mol-a'],
      tursoPath: '/usr/local/bin/turso',
      tursoArgs: ['--org', 'acme'],
      env: { TURSO_API_TOKEN: 'env-only-token' },
    })

    await provider.capture(captureInput() as never)

    expect(dump.dumpToFile).toHaveBeenCalledWith(
      '/usr/local/bin/turso',
      ['db', 'shell', 'mol-a', '--org', 'acme', '.dump'],
      '/tmp/work/turso-fixture/mol-a.sql',
      { TURSO_API_TOKEN: 'env-only-token' },
    )
  })

  it('treats a zero-byte export as a FAILURE, not an empty database', async () => {
    dump.dumpToFile.mockResolvedValue(0)
    fsp.readFile.mockResolvedValue(Buffer.alloc(0))
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })

    await expect(provider.capture(captureInput() as never)).rejects.toThrow(/zero-byte|empty/i)
  })

  it('refuses a dump whose size changed under it', async () => {
    dump.dumpToFile.mockResolvedValue(128)
    fsp.readFile.mockResolvedValue(Buffer.alloc(64))
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })

    await expect(provider.capture(captureInput() as never)).rejects.toThrow(/changed under us/i)
  })

  it('captures nothing — successfully — only when the config DECLARES none', async () => {
    const provider = createTursoExternalStateProvider({ databaseNames: () => [] })

    const result = await provider.capture(captureInput() as never)

    expect(result.parts).toEqual([])
    expect(result.records).toEqual([])
    expect(dump.dumpToFile).not.toHaveBeenCalled()
  })

  it.each([
    ['undefined', undefined],
    ['a bare string', 'mol-a'],
    ['a Set', new Set(['mol-a'])],
    ['an array with an empty name', ['']],
    ['a flag-prefixed name', ['--help']],
    ['a control character in a name', ['mol\n-a']],
  ])(
    'rejects a resolver that returned %s rather than reading it as "owns nothing"',
    async (_label, value) => {
      const provider = createTursoExternalStateProvider({
        databaseNames: () => value as unknown as string[],
      })

      await expect(provider.capture(captureInput() as never)).rejects.toThrow(
        /must return an array/i,
      )
      expect(dump.dumpToFile).not.toHaveBeenCalled()
    },
  )

  it('refuses duplicate database names', async () => {
    const provider = createTursoExternalStateProvider({
      databaseNames: () => ['mol-a', 'mol-a'],
    })

    await expect(provider.capture(captureInput() as never)).rejects.toThrow(/duplicate/i)
    expect(dump.dumpToFile).not.toHaveBeenCalled()
  })
})

describe('restore', () => {
  const restoreInput = (records: { kind: string; id: string; part?: string }[]) => ({
    projectId: 'p1',
    records,
    partPath: (part: string) => `/archive/${part}`,
  })

  it('streams each archived SQL file into turso db shell <name>', async () => {
    const provider = createTursoExternalStateProvider({
      databaseNames: () => ['mol-a'],
      tursoArgs: ['--org', 'acme'],
      env: { TURSO_API_TOKEN: 'env-only-token' },
    })

    await provider.restore(
      restoreInput([{ kind: KIND, id: 'mol-a', part: 'database/turso/mol-a.sql' }]) as never,
    )

    expect(dump.restoreFromFile).toHaveBeenCalledWith(
      'turso',
      ['db', 'shell', 'mol-a', '--org', 'acme'],
      '/archive/database/turso/mol-a.sql',
      { TURSO_API_TOKEN: 'env-only-token' },
    )
  })

  it('validates every destination before invoking Turso', async () => {
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })
    const record = { kind: KIND, id: 'mol-a', part: 'database/turso/mol-a.sql' }

    await expect(provider.restore(restoreInput([record, record]) as never)).rejects.toThrow(
      /duplicate/,
    )
    expect(dump.restoreFromFile).not.toHaveBeenCalled()
  })

  it('refuses to restore a database the config does not name', async () => {
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })

    await expect(
      provider.restore(
        restoreInput([{ kind: KIND, id: 'mol-ghost', part: 'database/turso/x.sql' }]) as never,
      ),
    ).rejects.toThrow(/does not name it/i)
  })

  it('refuses a record with no part to restore from', async () => {
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })

    await expect(
      provider.restore(restoreInput([{ kind: KIND, id: 'mol-a' }]) as never),
    ).rejects.toThrow(/no export to restore from/i)
  })

  it('refuses a non-file or non-absolute part path', async () => {
    fsp.lstat.mockResolvedValue({ isFile: () => false })
    const provider = createTursoExternalStateProvider({ databaseNames: () => ['mol-a'] })

    await expect(
      provider.restore(
        restoreInput([{ kind: KIND, id: 'mol-a', part: 'database/turso/mol-a.sql' }]) as never,
      ),
    ).rejects.toThrow(/absolute file path/i)
    expect(dump.restoreFromFile).not.toHaveBeenCalled()
  })
})
