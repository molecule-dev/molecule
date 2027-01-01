import { describe, expect, it, vi } from 'vitest'

import {
  addChangeSpan,
  changedSpan,
  computeContentRevision,
  countLines,
  diffChangeSpans,
  EDIT_EXCERPT_MAX_LINES,
  type EditReplacementFailure,
  expandDeclarationSpans,
  findFormattedMatchNeighborhood,
  findImportBlockNeighborhood,
  renderEditExcerpt,
  renderSmallFile,
} from '../edit-excerpt.js'
import { buildTools } from '../index.js'
import type { ExecutionBackend } from '../types.js'

/** A file of `n` numbered lines: `line 1` … `line n`. */
const fileOf = (n: number): string =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

/**
 * A backend over one in-memory file, so reads after a write see the write.
 *
 * @param initial - The file's starting content, or null for a missing file.
 * @returns The backend plus a handle on the current content.
 */
function memoryBackend(
  initial: string | null,
): ExecutionBackend & { current: () => string | null } {
  let content = initial
  return {
    projectRoot: '/test',
    current: () => content,
    readFile: vi.fn(async () => {
      if (content === null) throw new Error('ENOENT')
      return content
    }),
    writeFile: vi.fn(async (_p: string, c: string) => {
      content = c
    }),
    deleteFile: vi.fn(),
    readDir: vi.fn().mockResolvedValue([]),
    run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
  }
}

describe('changedSpan / addChangeSpan', () => {
  it('finds the changed region of a single replacement', () => {
    expect(changedSpan('aaa bbb ccc', 'aaa XYZ ccc')).toEqual({ start: 4, end: 7 })
    expect(changedSpan('same', 'same')).toBeNull()
  })

  it('a deletion is a zero-width span at the cut', () => {
    expect(changedSpan('keep DROP keep', 'keep keep')).toEqual({ start: 5, end: 5 })
  })

  it('shifts earlier spans that sit after a later change, keeping latest coordinates', () => {
    // First change near the end, then a growing change near the start.
    let spans = addChangeSpan([], 'aaa bbb ccc', 'aaa bbb ZZZ')
    expect(spans).toEqual([{ start: 8, end: 11 }])
    spans = addChangeSpan(spans, 'aaa bbb ZZZ', 'LONGER bbb ZZZ')
    expect(spans).toEqual([
      { start: 0, end: 6 },
      { start: 11, end: 14 },
    ])
  })

  it('merges overlapping changes', () => {
    let spans = addChangeSpan([], 'abcdef', 'abXYef')
    spans = addChangeSpan(spans, 'abXYef', 'abXYZZf')
    expect(spans).toEqual([{ start: 2, end: 6 }])
  })
})

describe('countLines', () => {
  it('counts the way read_file does', () => {
    expect(countLines('')).toBe(0)
    expect(countLines('a')).toBe(1)
    expect(countLines('a\nb')).toBe(2)
    expect(countLines('a\nb\n')).toBe(3)
  })
})

describe('renderEditExcerpt', () => {
  it('numbers the edited line with context', () => {
    const content = fileOf(20)
    const at = content.indexOf('line 10')
    const out = renderEditExcerpt(content, [{ start: at, end: at + 'line 10'.length }])
    expect(out.split('\n')).toEqual([
      '7: line 7',
      '8: line 8',
      '9: line 9',
      '10: line 10',
      '11: line 11',
      '12: line 12',
      '13: line 13',
    ])
  })

  it('separates distant regions and merges touching ones', () => {
    const content = fileOf(40)
    const span = (n: number): { start: number; end: number } => {
      const at = content.indexOf(`line ${n}\n`)
      return { start: at, end: at + `line ${n}`.length }
    }
    const out = renderEditExcerpt(content, [span(5), span(8), span(30)])
    const rows = out.split('\n')
    expect(rows[0]).toBe('2: line 2')
    expect(rows).toContain('11: line 11')
    expect(rows).toContain('…')
    expect(rows).toContain('27: line 27')
    expect(rows[rows.length - 1]).toBe('33: line 33')
  })

  it(`caps a huge edit at ${EDIT_EXCERPT_MAX_LINES} lines and names what it left out`, () => {
    const content = fileOf(500)
    const start = content.indexOf('line 100\n')
    const end = content.indexOf('line 400\n') + 'line 400'.length
    const rows = renderEditExcerpt(content, [{ start, end }]).split('\n')
    const numberedRows = rows.filter((r) => /^\d+: /.test(r))
    expect(numberedRows.length).toBe(EDIT_EXCERPT_MAX_LINES)
    expect(rows[0]).toBe('97: line 97')
    expect(rows[rows.length - 1]).toBe('403: line 403')
    expect(rows.some((r) => /^… \(lines \d+-\d+ not shown\)$/.test(r))).toBe(true)
  })

  it('lists regions that did not fit at all', () => {
    const content = fileOf(1000)
    const spans = [100, 200, 300, 400, 500, 600, 700, 800, 900, 990].map((n) => {
      const at = content.indexOf(`line ${n}\n`)
      return { start: at, end: at + `line ${n}`.length }
    })
    const out = renderEditExcerpt(content, spans)
    const numberedRows = out.split('\n').filter((r) => /^\d+: /.test(r))
    expect(numberedRows.length).toBeLessThanOrEqual(EDIT_EXCERPT_MAX_LINES)
    expect(out).toMatch(/also edited, not shown: lines 987-993\)$/)
  })

  it('cuts a very long (minified) line', () => {
    const content = `short\n${'x'.repeat(5000)}\nshort`
    const at = content.indexOf('x')
    const out = renderEditExcerpt(content, [{ start: at, end: at + 1 }])
    expect(out.length).toBeLessThan(600)
    expect(out).toMatch(/\(\+4760 chars\)/)
  })
})

describe('renderSmallFile', () => {
  it('numbers a small file and declines a big one', () => {
    expect(renderSmallFile('a\nb')).toBe('1: a\n2: b')
    expect(renderSmallFile(fileOf(200))).toBeNull()
    expect(renderSmallFile('')).toBeNull()
  })
})

describe('edit_file / write_file results show the result', () => {
  it('edit_file returns the edited region as it now reads, numbered, plus the total line count', async () => {
    const backend = memoryBackend(fileOf(50))
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: 'src/a.ts',
      old_string: 'line 25',
      new_string: 'line 25\ninserted A\ninserted B',
    })) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, replacementsApplied: 1, totalLines: 52 })
    const rows = String(result.excerpt).split('\n')
    expect(rows).toContain('26: inserted A')
    expect(rows).toContain('27: inserted B')
    // The insertion lands before line 26, so context starts three lines above it.
    expect(rows[0]).toBe('23: line 23')
    expect(rows[rows.length - 1]).toBe('30: line 28')
    // The excerpt agrees with what was written.
    expect(backend.current()!.split('\n')[25]).toBe('inserted A')
  })

  it('a batch edit shows each region at its FINAL line numbers', async () => {
    const backend = memoryBackend(fileOf(100))
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: 'src/a.ts',
      replacements: [
        { old_string: 'line 80\n', new_string: 'line 80 changed\n' },
        { old_string: 'line 10\n', new_string: 'line 10\nnew 1\nnew 2\n' },
      ],
    })) as Record<string, unknown>
    const rows = String(result.excerpt).split('\n')
    expect(rows).toContain('11: new 1')
    // Two lines were added above, so line 80 is now line 82.
    expect(rows).toContain('82: line 80 changed')
    expect(backend.current()!.split('\n')[81]).toBe('line 80 changed')
  })

  it('a whitespace-tolerant edit is shown too', async () => {
    const backend = memoryBackend('a\n    const x = 1\nb')
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: 'src/a.ts',
      old_string: 'const x=1',
      new_string: '    const x = 2',
    })) as Record<string, unknown>
    expect(result.ok).toBe(true)
    expect(String(result.excerpt)).toContain('2:     const x = 2')
  })

  it('keeps the old fields and shape (alreadyApplied still reported)', async () => {
    const backend = memoryBackend('aaa\nthis new text is already in the file\n')
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: 'src/a.ts',
      replacements: [
        { old_string: 'aaa', new_string: 'bbb' },
        { old_string: 'gone', new_string: 'this new text is already in the file' },
      ],
    })) as Record<string, unknown>
    expect(result).toMatchObject({
      path: '/test/src/a.ts',
      ok: true,
      replacementsApplied: 1,
      alreadyApplied: 1,
    })
    expect(String(result.excerpt)).toContain('1: bbb')
  })

  it('redacts secrets in the excerpt', async () => {
    const backend = memoryBackend('# env\nOTHER=1\n')
    const edit = buildTools(backend).find((t) => t.name === 'edit_file')!
    const result = (await edit.execute({
      path: '.env',
      old_string: 'OTHER=1',
      new_string: 'OTHER=1\nAPI_KEY=sk-live-abcdef123456',
    })) as Record<string, unknown>
    expect(String(result.excerpt)).not.toContain('sk-live-abcdef123456')
    expect(String(result.excerpt)).toContain('API_KEY=[REDACTED]')
  })

  it('write_file of a small new file returns its numbered lines and line count', async () => {
    const backend = memoryBackend(null)
    const write = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await write.execute({
      path: 'src/b.ts',
      content: 'export const a = 1\nexport const b = 2\n',
    })) as Record<string, unknown>
    expect(result).toMatchObject({ ok: true, totalLines: 3 })
    expect(result.excerpt).toBe('1: export const a = 1\n2: export const b = 2\n3: ')
    expect(result.diff).toMatchObject({ type: 'created' })
  })

  it('write_file of a big file returns only the line count — never echoes it back', async () => {
    const backend = memoryBackend(null)
    const write = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await write.execute({ path: 'src/big.ts', content: fileOf(300) })) as Record<
      string,
      unknown
    >
    expect(result).toMatchObject({ ok: true, totalLines: 300 })
    expect(result.excerpt).toBeUndefined()
  })
})

describe('write_file diff counts the lines it changed, not the length delta', () => {
  /** m141's file before the rewrite: `{article.favoriteLabel ?? 'Favorite'}`. */
  const articleBefore = [
    'export function ArticlePreview({ article }: { article: Article }) {',
    '  return (',
    '    <div className="article-preview">',
    '      <button className="btn btn-outline-primary">',
    "        {article.favoriteLabel ?? 'Favorite'}",
    '      </button>',
    '    </div>',
    '  )',
    '}',
  ].join('\n')

  /** m141's file after the rewrite: the same line, one ternary instead. */
  const articleAfter = articleBefore.replace(
    "{article.favoriteLabel ?? 'Favorite'}",
    "{article.favorited ? 'Unfavorite' : 'Favorite'}",
  )

  /**
   * Run write_file over an in-memory file and return its `diff`.
   *
   * @param before - The file's content before the write.
   * @param after - The content the tool is asked to write.
   * @returns The diff summary from the tool result.
   */
  async function writeDiff(
    before: string | null,
    after: string,
  ): Promise<{ type: string; linesAdded: number; linesRemoved: number }> {
    const backend = memoryBackend(before)
    const write = buildTools(backend).find((t) => t.name === 'write_file')!
    const result = (await write.execute({ path: 'src/ArticlePreview.tsx', content: after })) as {
      diff: { type: string; linesAdded: number; linesRemoved: number }
    }
    return result.diff
  }

  it("reports m141's one-line rewrite as +1/−1 (a 0/0 result reads as a no-op)", async () => {
    // The rewrite leaves the line count identical — the shape the length delta
    // reported as `0/0`, telling the model its write changed nothing.
    expect(articleAfter.split('\n').length).toBe(articleBefore.split('\n').length)
    expect(await writeDiff(articleBefore, articleAfter)).toEqual({
      type: 'modified',
      linesAdded: 1,
      linesRemoved: 1,
    })
  })

  it('reports a whitespace-only change as +1/−1 too', async () => {
    const before = 'a\nconst value = 1\nb'
    const after = 'a\nconst value = 1  \nb'
    expect(await writeDiff(before, after)).toEqual({
      type: 'modified',
      linesAdded: 1,
      linesRemoved: 1,
    })
  })

  it('reports the real counts for a block rewrite that adds a line', async () => {
    // Two lines become three: the length delta happened to equal +1, but the
    // lines that actually changed are all five.
    const before = 'a\ntwo old lines\nthat are replaced\nz'
    const after = 'a\nthree new lines\nthat replace them\nand say more\nz'
    expect(await writeDiff(before, after)).toEqual({
      type: 'modified',
      linesAdded: 3,
      linesRemoved: 2,
    })
  })

  it('reports an insertion as +1/−0', async () => {
    expect(await writeDiff('a\nb', 'a\ninserted\nb')).toEqual({
      type: 'modified',
      linesAdded: 1,
      linesRemoved: 0,
    })
  })

  it('reports a content-identical write as unchanged, not modified 0/0', async () => {
    expect(await writeDiff(articleBefore, articleBefore)).toEqual({
      type: 'unchanged',
      linesAdded: 0,
      linesRemoved: 0,
    })
  })

  it('still reports a new file as created with its line count', async () => {
    expect(await writeDiff(null, articleBefore)).toEqual({
      type: 'created',
      linesAdded: 9,
      linesRemoved: 0,
    })
  })
})

describe('formatter-safe post-format excerpts, revisions, and structured diagnostics', () => {
  it('computes deterministic 12-hex content revisions sensitive to formatting changes', () => {
    const raw = "import { z, a } from './x.js'\nexport const v = fn(1, 2)\n"
    const formatted = "import { a, z } from './x.js'\nexport const v = fn(\n  1,\n  2,\n)\n"
    const rev1 = computeContentRevision(raw)
    const rev2 = computeContentRevision(formatted)
    expect(rev1).toMatch(/^[0-9a-f]{12}$/)
    expect(rev2).toMatch(/^[0-9a-f]{12}$/)
    expect(rev1).toBe(computeContentRevision(raw))
    expect(rev1).not.toBe(rev2)
  })

  it('keeps distant post-format changes as separate tight spans instead of one truncated span', () => {
    const body = Array.from({ length: 120 }, (_, i) => `export const mid${i + 1} = ${i + 1}`).join(
      '\n',
    )
    const before = [
      "import { zeta, alpha } from './mod.js'",
      '',
      body,
      "export const out = reportValue('summary', 'long payload here')",
      '',
    ].join('\n')
    const after = [
      "import { alpha, zeta } from './mod.js'",
      '',
      body,
      'export const out = reportValue(',
      "  'summary',",
      "  'long payload here',",
      ')',
      '',
    ].join('\n')

    const spans = diffChangeSpans(before, after)
    expect(spans).toHaveLength(2)
    const excerpt = renderEditExcerpt(after, expandDeclarationSpans(after, spans))
    expect(excerpt).toContain("1: import { alpha, zeta } from './mod.js'")
    expect(excerpt).toContain('123: export const out = reportValue(')
    expect(excerpt).toContain("125:   'long payload here',")
    expect(excerpt).toContain('…')
  })

  it('expands changed spans to cover enclosing multi-line import declarations', () => {
    const content = [
      'import {',
      '  alpha,',
      '  beta,',
      '  gamma,',
      '  delta,',
      '  epsilon,',
      '  zeta,',
      "} from './symbols.js'",
      '',
      'export const n = 1',
    ].join('\n')
    const at = content.indexOf('  delta,')
    const expanded = expandDeclarationSpans(content, [{ start: at, end: at + '  delta,'.length }])
    const excerpt = renderEditExcerpt(content, expanded)
    expect(excerpt).toContain('1: import {')
    expect(excerpt).toContain("8: } from './symbols.js'")
  })

  it('locates formatter-reordered imports across single-line and multi-statement blocks', () => {
    const disk = [
      "import { a } from './a.js'",
      "import { b } from './b.js'",
      "import { alpha, beta, gamma } from './hooks.js'",
      '',
      'export const run = () => alpha + beta + gamma',
    ].join('\n')

    const singleHit = findImportBlockNeighborhood(
      disk,
      "import { gamma, alpha, beta } from './hooks.js'",
    )
    expect(singleHit).toMatchObject({
      specifiers: ['./hooks.js'],
      lineRange: { start: 3, end: 3 },
    })
    expect(singleHit?.snippet).toBe("3: import { alpha, beta, gamma } from './hooks.js'")

    const multiHit = findImportBlockNeighborhood(
      disk,
      "import { b } from './b.js'\nimport { a } from './a.js'",
    )
    expect(multiHit).toMatchObject({
      specifiers: ['./a.js', './b.js'],
      lineRange: { start: 1, end: 2 },
    })
    expect(multiHit?.snippet).toContain("1: import { a } from './a.js'")
    expect(multiHit?.snippet).toContain("2: import { b } from './b.js'")
  })

  it('locates multiline calls wrapped by formatting without breaking word-boundary safety', () => {
    const disk = [
      'export function verify(items: string[]) {',
      '  recordMetric(',
      '    21,',
      '    `count=${items.length} first=${items[0]}`,',
      '  )',
      '  // the request handler map for every resource',
      '  const a = 10',
      '}',
    ].join('\n')

    const hit = findFormattedMatchNeighborhood(
      disk,
      '  recordMetric(21, `count=${items.length} first=${items[0]}`)',
    )
    expect(hit?.kind).toBe('unique')
    expect(hit?.matches).toEqual([{ start: 2, end: 5 }])
    expect(hit?.snippet).toContain('2:   recordMetric(')
    expect(hit?.snippet).toContain('3:     21,')
    expect(hit?.snippet).toContain('5:   )')

    // Word boundary protection: merged words or numeric prefixes must NOT falsely match.
    expect(
      findFormattedMatchNeighborhood(disk, '// the request handler map for everyresource'),
    ).toBeNull()
    expect(findFormattedMatchNeighborhood(disk, 'const a = 1')).toBeNull()
  })

  it('returns post-format excerpt and revision on edit_file and large write_file when onAfterWrite formats', async () => {
    const body = Array.from({ length: 65 }, (_, i) => `export const row${i + 1} = ${i + 1}`).join(
      '\n',
    )
    const initial = [
      "import { zebra, alpha } from './helpers.js'",
      '',
      body,
      "export const msg = emit('hello', 'world')",
      '',
    ].join('\n')
    let disk: string | null = null
    const backend: ExecutionBackend = {
      projectRoot: '/test',
      readFile: vi.fn(async () => {
        if (disk === null) throw new Error('ENOENT')
        return disk
      }),
      writeFile: vi.fn(async (_p: string, c: string) => {
        disk = c
      }),
      deleteFile: vi.fn(),
      readDir: vi.fn().mockResolvedValue([]),
      run: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    }
    const formatOnDisk = async (): Promise<void> => {
      if (disk === null) return
      disk = disk
        .replace(
          "import { zebra, alpha } from './helpers.js'",
          "import { alpha, zebra } from './helpers.js'",
        )
        .replace(
          "export const msg = emit('hello', 'world')",
          "export const msg = emit(\n  'hello',\n  'world',\n)",
        )
        .replace(
          "export const msg = emit('updated', 'world')",
          "export const msg = emit(\n  'updated',\n  'world',\n)",
        )
    }

    const tools = buildTools(backend, { onAfterWrite: formatOnDisk })
    const write = tools.find((t) => t.name === 'write_file')!
    const edit = tools.find((t) => t.name === 'edit_file')!

    const writeRes = (await write.execute({
      path: 'src/large.ts',
      content: initial,
    })) as Record<string, unknown>
    expect(writeRes.ok).toBe(true)
    expect(writeRes.formatted).toBe(true)
    expect(writeRes.revision).toBe(computeContentRevision(disk!))
    expect(String(writeRes.excerpt)).toContain("1: import { alpha, zebra } from './helpers.js'")
    expect(String(writeRes.excerpt)).toContain('68: export const msg = emit(')
    // Compact post-format diff excerpt: does NOT echo all 65 unchanged middle rows.
    expect(String(writeRes.excerpt)).not.toContain('row35')

    const editRes = (await edit.execute({
      path: 'src/large.ts',
      expected_revision: writeRes.revision,
      old_string: "export const msg = emit(\n  'hello',\n  'world',\n)",
      new_string: "export const msg = emit('updated', 'world')",
    })) as Record<string, unknown>
    expect(editRes.ok).toBe(true)
    expect(editRes.formatted).toBe(true)
    expect(editRes.revision).toBe(computeContentRevision(disk!))
    expect(editRes.revision).not.toBe(writeRes.revision)
    expect(String(editRes.excerpt)).toContain("  'updated',")
    expect(JSON.stringify(editRes)).not.toContain('\u2014')
  })

  it('returns structured failure metadata across reordered imports, wrapped calls, shifted edits, ambiguous matches, and stale revisions while leaving disk byte-identical', async () => {
    const initial = [
      "import { alpha, beta, gamma } from './hooks.js'",
      '',
      'export function run(slug: string, count: number) {',
      '  const dup = logEntry(slug)',
      '  const dup2 = logEntry(slug)',
      '  recordMetric(',
      '    21,',
      '    `slug=${slug} count=${count}`,',
      '  )',
      '  return dup + dup2',
      '}',
      '',
    ].join('\n')
    const backend = memoryBackend(initial)
    const tools = buildTools(backend)
    const read = tools.find((t) => t.name === 'read_file')!
    const edit = tools.find((t) => t.name === 'edit_file')!

    const readRes = (await read.execute({ path: 'src/sample.ts' })) as { revision?: string }
    const initialRev = computeContentRevision(initial)
    expect(readRes.revision).toBe(initialRev)

    // 1. Formatter-reordered import + wrapped multiline call in one atomic batch.
    const formattedFail = (await edit.execute({
      path: 'src/sample.ts',
      replacements: [
        {
          old_string: "import { gamma, alpha, beta } from './hooks.js'",
          new_string: "import { alpha, beta } from './hooks.js'",
        },
        {
          old_string: '  recordMetric(21, `slug=${slug} count=${count}`)',
          new_string: '  recordMetric(22, `slug=${slug} count=${count}`)',
        },
      ],
    })) as {
      error: string
      code: string
      revision: string
      replacementIndex: number
      reason: string
      actualSnippet?: string
      failures?: EditReplacementFailure[]
    }
    expect(formattedFail.code).toBe('REPLACEMENT_FAILED')
    expect(formattedFail.revision).toBe(initialRev)
    expect(formattedFail.replacementIndex).toBe(0)
    expect(formattedFail.reason).toBe('not_found')
    expect(formattedFail.failures).toHaveLength(2)
    expect(formattedFail.failures?.[0]).toMatchObject({
      replacementIndex: 0,
      reason: 'not_found',
      actualLineRange: { start: 1, end: 1 },
    })
    expect(formattedFail.failures?.[0]?.actualSnippet).toContain(
      "1: import { alpha, beta, gamma } from './hooks.js'",
    )
    expect(formattedFail.failures?.[1]).toMatchObject({
      replacementIndex: 1,
      reason: 'not_found',
    })
    expect(formattedFail.failures?.[1]?.actualSnippet).toContain('6:   recordMetric(')
    expect(formattedFail.failures?.[1]?.actualSnippet).toContain('7:     21,')
    expect(formattedFail.error).not.toContain('NONE of its lines appear')
    expect(JSON.stringify(formattedFail)).not.toContain('\u2014')
    expect(backend.current()).toBe(initial)

    // 2. Earlier replacement shifts lines AND another replacement overlaps earlier text:
    //    reports shiftedByReplacementIndex and exact unchanged disk line numbers.
    const shiftedFail = (await edit.execute({
      path: 'src/sample.ts',
      replacements: [
        {
          old_string: "import { alpha, beta, gamma } from './hooks.js'",
          new_string: "// added 1\n// added 2\nimport { alpha, beta } from './hooks.js'",
        },
        {
          old_string: "import { alpha, beta, gamma } from './hooks.js'\n",
          new_string: '',
        },
        {
          old_string: '  return dup + dup2\n  // wrong line',
          new_string: '  return 0',
        },
      ],
    })) as {
      error: string
      failures?: EditReplacementFailure[]
    }
    expect(shiftedFail.failures?.[0]).toMatchObject({
      replacementIndex: 1,
      reason: 'not_found',
      shiftedByReplacementIndex: 0,
      actualLineRange: { start: 1, end: 4 },
    })
    expect(shiftedFail.failures?.[0]?.actualSnippet).toContain(
      "1: import { alpha, beta, gamma } from './hooks.js'",
    )
    // Replacement 2 failed after Replacement 0 added 2 lines in memory, yet its snippet
    // MUST still report exact unchanged disk line numbers (line 10, not shifted line 12).
    expect(shiftedFail.failures?.[1]).toMatchObject({
      replacementIndex: 2,
      reason: 'not_found',
    })
    expect(shiftedFail.failures?.[1]?.actualSnippet).toContain('10:   return dup + dup2')
    expect(shiftedFail.failures?.[1]?.actualSnippet).not.toContain('12:   return dup + dup2')
    expect(JSON.stringify(shiftedFail)).not.toContain('\u2014')
    expect(backend.current()).toBe(initial)

    // 3. Repeated identical fragment -> strictly rejected as ambiguous with matchCount & snippet.
    const ambigFail = (await edit.execute({
      path: 'src/sample.ts',
      old_string: 'logEntry(slug)',
      new_string: 'logEntry(slug, true)',
    })) as {
      code: string
      reason: string
      matchCount: number
      matchLines: number[]
      actualSnippet?: string
      error: string
    }
    expect(ambigFail.code).toBe('AMBIGUOUS_MATCH')
    expect(ambigFail.reason).toBe('ambiguous')
    expect(ambigFail.matchCount).toBe(2)
    expect(ambigFail.matchLines).toEqual([4, 5])
    expect(ambigFail.actualSnippet).toContain('4:   const dup = logEntry(slug)')
    expect(ambigFail.actualSnippet).toContain('5:   const dup2 = logEntry(slug)')
    expect(JSON.stringify(ambigFail)).not.toContain('\u2014')
    expect(backend.current()).toBe(initial)

    // 4. Concurrent source mutation rejected via expected_revision without touching disk.
    const staleFail = (await edit.execute({
      path: 'src/sample.ts',
      expected_revision: '000000000000',
      old_string: 'return dup + dup2',
      new_string: 'return dup',
    })) as {
      code: string
      reason: string
      expectedRevision: string
      actualRevision: string
      revision: string
      error: string
    }
    expect(staleFail.code).toBe('STALE_REVISION')
    expect(staleFail.reason).toBe('stale_revision')
    expect(staleFail.expectedRevision).toBe('000000000000')
    expect(staleFail.actualRevision).toBe(initialRev)
    expect(staleFail.revision).toBe(initialRev)
    expect(JSON.stringify(staleFail)).not.toContain('\u2014')
    expect(backend.current()).toBe(initial)
  })
})
