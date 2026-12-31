/**
 * Regression suite for targeted `read_file` window budgeting:
 * - explicit narrow windows stay bounded instead of expanding into a full-file dump;
 * - repeated sequential paging still collapses small files into one call (at most once per version);
 * - file content changes reset paging and whole-file history;
 * - secrets remain redacted across narrow windows, expanded paging, and whole-file reads;
 * - explicit whole-file reads suppress redundant full-file re-dumps on later windowed reads.
 */
import { describe, expect, it, vi } from 'vitest'

import { buildTools } from '../tools.js'
import type { ExecutionBackend } from '../types.js'

interface ReadResult {
  path?: string
  content?: string
  offset?: number
  lines?: number
  totalLines?: number
  truncated?: boolean
  note?: string
  error?: string
}

function makeBackend(files: Record<string, string>): ExecutionBackend {
  return {
    projectRoot: '/test',
    readFile: vi.fn(async (filePath: string) => {
      if (filePath in files) return files[filePath]
      throw new Error(`ENOENT: no such file or directory, open '${filePath}'`)
    }),
    writeFile: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    readDir: vi.fn(async () => []),
    run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  }
}

function numberedLines(count: number, prefix = 'export const line'): string {
  return Array.from({ length: count }, (_, idx) => `${prefix}_${idx + 1} = ${idx + 1}`).join('\n')
}

describe('read_file window budget and sequential paging detection', () => {
  it('respects two nearby narrow reads of a 407-line file without expanding into a full-file dump', async () => {
    const backend = makeBackend({ '/test/src/app.ts': numberedLines(407) })
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!

    const first = (await readFile.execute({
      path: '/test/src/app.ts',
      offset: 120,
      limit: 8,
    })) as ReadResult
    expect(first.lines).toBe(8)
    expect(first.offset).toBe(120)
    expect(first.totalLines).toBe(407)
    expect(first.truncated).toBe(true)
    expect(first.content).toContain('line_120')
    expect(first.content).not.toContain('line_128')

    // Second nearby narrow read (separated by a small gap) stays 8 lines.
    const secondGap = (await readFile.execute({
      path: '/test/src/app.ts',
      offset: 145,
      limit: 8,
    })) as ReadResult
    expect(secondGap.lines).toBe(8)
    expect(secondGap.offset).toBe(145)
    expect(secondGap.truncated).toBe(true)
    expect(secondGap.content).toContain('line_145')
    expect(secondGap.content).not.toContain('line_407')

    // Immediately adjacent narrow read also stays 8 lines.
    const thirdAdjacent = (await readFile.execute({
      path: '/test/src/app.ts',
      offset: 153,
      limit: 8,
    })) as ReadResult
    expect(thirdAdjacent.lines).toBe(8)
    expect(thirdAdjacent.offset).toBe(153)
    expect(thirdAdjacent.truncated).toBe(true)
    expect(thirdAdjacent.content).not.toContain('line_407')
  })

  it('auto-expands small files on repeated sequential paging windows, once per version', async () => {
    const backend = makeBackend({ '/test/src/large-small.ts': numberedLines(300) })
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!

    // Two consecutive page-sized windows (40+ lines each, stepping forward) trigger expansion.
    const p1 = (await readFile.execute({
      path: '/test/src/large-small.ts',
      offset: 1,
      limit: 40,
    })) as ReadResult
    expect(p1.lines).toBe(40)
    expect(p1.truncated).toBe(true)

    const p2 = (await readFile.execute({
      path: '/test/src/large-small.ts',
      offset: 41,
      limit: 40,
    })) as ReadResult
    expect(p2.lines).toBe(300)
    expect(p2.totalLines).toBe(300)
    expect(p2.content).toContain('line_300')
    expect(p2.note).toContain('not paged')

    // A later narrow read of the unchanged file returns only its window.
    const p3 = (await readFile.execute({
      path: '/test/src/large-small.ts',
      offset: 200,
      limit: 10,
    })) as ReadResult
    expect(p3.lines).toBe(10)
    expect(p3.note).toContain('returned earlier')
  })

  it('detects sustained 3-step sequential scanning with medium windows', async () => {
    const backend = makeBackend({ '/test/src/scan.ts': numberedLines(250) })
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!

    const w1 = (await readFile.execute({
      path: '/test/src/scan.ts',
      offset: 1,
      limit: 25,
    })) as ReadResult
    expect(w1.lines).toBe(25)

    const w2 = (await readFile.execute({
      path: '/test/src/scan.ts',
      offset: 26,
      limit: 25,
    })) as ReadResult
    expect(w2.lines).toBe(25)

    // Third consecutive sequential step spans 75 lines (>= 60): recognized as sequential paging.
    const w3 = (await readFile.execute({
      path: '/test/src/scan.ts',
      offset: 51,
      limit: 25,
    })) as ReadResult
    expect(w3.lines).toBe(250)
    expect(w3.content).toContain('line_250')
    expect(w3.note).toContain('not paged')
  })

  it('resets paging and whole-file history when file contents change', async () => {
    const files: Record<string, string> = {
      '/test/src/changing.ts': numberedLines(200, 'const v1_line'),
    }
    const readFile = buildTools(makeBackend(files)).find((t) => t.name === 'read_file')!

    // First page of v1.
    const v1First = (await readFile.execute({
      path: '/test/src/changing.ts',
      offset: 1,
      limit: 40,
    })) as ReadResult
    expect(v1First.lines).toBe(40)

    // Content changes before the next window: v1 history must not trigger expansion on v2's first read.
    files['/test/src/changing.ts'] = numberedLines(200, 'const v2_line')
    const v2First = (await readFile.execute({
      path: '/test/src/changing.ts',
      offset: 41,
      limit: 40,
    })) as ReadResult
    expect(v2First.lines).toBe(40)
    expect(v2First.truncated).toBe(true)
    expect(v2First.content).toContain('v2_line_41')
    expect(v2First.content).not.toContain('v2_line_200')

    // A second sequential page of v2 DOES expand v2.
    const v2Second = (await readFile.execute({
      path: '/test/src/changing.ts',
      offset: 81,
      limit: 40,
    })) as ReadResult
    expect(v2Second.lines).toBe(200)
    expect(v2Second.content).toContain('v2_line_200')

    // Changing content again to v3 clears the "returned earlier" state from v2.
    files['/test/src/changing.ts'] = numberedLines(200, 'const v3_line')
    const v3Read = (await readFile.execute({
      path: '/test/src/changing.ts',
      offset: 10,
      limit: 8,
    })) as ReadResult
    expect(v3Read.lines).toBe(8)
    expect(v3Read.note).not.toContain('returned earlier')
  })

  it('redacts secrets across narrow windows, sequential expansion, and explicit whole-file reads', async () => {
    const fakeStripeKey = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('_')
    const fakeDbPassword = ['super', 'secret', 'pw'].join('_')
    const fakeDbUrl = `postgres://admin:${fakeDbPassword}@db.internal:5432/app`
    const envLines = [
      'APP_ENV=development',
      'PORT=4000',
      `STRIPE_SECRET_KEY=${fakeStripeKey}`,
      `DATABASE_URL=${fakeDbUrl}`,
      ...Array.from({ length: 90 }, (_, idx) => `PUBLIC_FLAG_${idx + 1}=enabled`),
    ].join('\n')
    const readFile = buildTools(makeBackend({ '/test/.env': envLines })).find(
      (t) => t.name === 'read_file',
    )!

    // Narrow window over the secret lines redacts values.
    const narrow = (await readFile.execute({
      path: '/test/.env',
      offset: 1,
      limit: 6,
    })) as ReadResult
    expect(narrow.lines).toBe(6)
    expect(narrow.content).not.toContain(fakeStripeKey)
    expect(narrow.content).not.toContain(fakeDbPassword)

    // Sequential paging expansion also redacts the full returned file.
    await readFile.execute({ path: '/test/.env', offset: 1, limit: 40 })
    const expanded = (await readFile.execute({
      path: '/test/.env',
      offset: 41,
      limit: 40,
    })) as ReadResult
    expect(expanded.lines).toBe(94)
    expect(expanded.content).not.toContain(fakeStripeKey)
    expect(expanded.content).not.toContain(fakeDbPassword)

    // Explicit whole-file read also redacts secrets.
    const whole = (await readFile.execute({ path: '/test/.env' })) as ReadResult
    expect(whole.content).not.toContain(fakeStripeKey)
    expect(whole.content).not.toContain(fakeDbPassword)
  })

  it('tracks explicit whole-file reads so subsequent windowed reads never re-dump the file', async () => {
    const backend = makeBackend({ '/test/src/already-read.ts': numberedLines(200) })
    const readFile = buildTools(backend).find((t) => t.name === 'read_file')!

    const whole = (await readFile.execute({ path: '/test/src/already-read.ts' })) as ReadResult
    expect(whole.content).toContain('line_1')
    expect(whole.content).toContain('line_200')

    // Even sequential page-sized reads afterwards stay windowed because the whole file was already returned.
    const w1 = (await readFile.execute({
      path: '/test/src/already-read.ts',
      offset: 1,
      limit: 40,
    })) as ReadResult
    expect(w1.lines).toBe(40)
    expect(w1.note).toContain('returned earlier')

    const w2 = (await readFile.execute({
      path: '/test/src/already-read.ts',
      offset: 41,
      limit: 40,
    })) as ReadResult
    expect(w2.lines).toBe(40)
    expect(w2.content).not.toContain('line_200')
    expect(w2.note).toContain('returned earlier')
  })
})
