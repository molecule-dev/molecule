import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { dumpToFile, restoreFromFile } from '../dump.js'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length) {
    await rm(dirs.pop() as string, { recursive: true, force: true })
  }
})

describe('dumpToFile / restoreFromFile', () => {
  it('streams stdout to disk and returns the exact byte count', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-dump-'))
    dirs.push(dir)
    const dest = join(dir, 'dump.sql')

    const bytes = await dumpToFile(
      process.execPath,
      ['-e', 'process.stdout.write("BEGIN TRANSACTION;\\nCOMMIT;\\n" + process.env.TEST_MARK)'],
      dest,
      { TEST_MARK: '-- ok\n' },
    )

    const written = await readFile(dest, 'utf8')
    expect(written).toBe('BEGIN TRANSACTION;\nCOMMIT;\n-- ok\n')
    expect(bytes).toBe(Buffer.byteLength(written))
  })

  it('refuses a zero-byte dump', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-dump-'))
    dirs.push(dir)
    const dest = join(dir, 'empty.sql')

    await expect(dumpToFile(process.execPath, ['-e', ''], dest)).rejects.toThrow(/0 bytes/i)
  })

  it('refuses a non-zero exit code and surfaces stderr', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-dump-'))
    dirs.push(dir)
    const dest = join(dir, 'fail.sql')

    await expect(
      dumpToFile(
        process.execPath,
        ['-e', 'process.stderr.write("auth failed"); process.exit(2)'],
        dest,
      ),
    ).rejects.toThrow(/exited 2: auth failed/)
  })

  it('refuses a signalled child even after writing bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-dump-'))
    dirs.push(dir)
    const dest = join(dir, 'killed.sql')

    await expect(
      dumpToFile(
        process.execPath,
        ['-e', 'process.stdout.write("partial"); process.kill(process.pid, "SIGTERM")'],
        dest,
      ),
    ).rejects.toThrow(/killed by SIGTERM/i)
  })

  it('streams a dump file into child stdin on restore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-restore-'))
    dirs.push(dir)
    const src = join(dir, 'in.sql')
    const out = join(dir, 'out.sql')
    await writeFile(src, 'CREATE TABLE items (id TEXT PRIMARY KEY);\n')

    await restoreFromFile(
      process.execPath,
      [
        '-e',
        'const fs=require("fs"); const data=fs.readFileSync(0,"utf8"); fs.writeFileSync(process.env.OUT_FILE, data);',
      ],
      src,
      { OUT_FILE: out },
    )

    expect(await readFile(out, 'utf8')).toBe('CREATE TABLE items (id TEXT PRIMARY KEY);\n')
  })

  it('fails restore when the child exits non-zero', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turso-restore-'))
    dirs.push(dir)
    const src = join(dir, 'in.sql')
    await writeFile(src, 'SELECT 1;\n')

    await expect(
      restoreFromFile(
        process.execPath,
        ['-e', 'process.stderr.write("bad sql"); process.exit(1)'],
        src,
      ),
    ).rejects.toThrow(/exited 1: bad sql/)
  })
})
