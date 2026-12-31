/**
 * Deterministic replay tests for `node_modules` dist and declaration read
 * guidance:
 * - `.d.ts` reads never claim compiled declarations are generated from README;
 * - compiled `.js` windowed reads never contradict `distNote` by recommending
 *   rereading an entire 55 KB compiled file with no offset/limit, while still
 *   preserving targeted line-range and explicit full-file implementation access;
 * - subpath package reads (`@molecule/api-static-site/annotated`,
 *   `@molecule/app-margin-notes-html/testing`, renamed exports like `./express`)
 *   preserve exact subpath identity instead of redirecting to root docs;
 * - ordinary project files keep full-file single-call and sequential paging
 *   notes intact;
 * - zero em-dashes (`\u2014`) appear in any generated guidance string.
 */
import { describe, expect, it, vi } from 'vitest'

import { buildTools, moleculeDistReadNote } from '../tools.js'
import type { ExecutionBackend } from '../types.js'

interface ReadResult {
  path?: string
  content?: string
  offset?: number
  lines?: number
  totalLines?: number
  truncated?: boolean
  note?: string
  distNote?: string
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

function makeSizedSource(targetBytes: number, prefix: string): string {
  const lines: string[] = []
  let bytes = 0
  let i = 1
  while (bytes < targetBytes) {
    const line = `export function ${prefix}_${i}(value: string): string { return value + ' padding_segment_${i}' }`
    lines.push(line)
    bytes += line.length + 1
    i += 1
  }
  return lines.join('\n')
}

describe('node_modules dist/declaration guidance replay', () => {
  const staticSitePkgJson = JSON.stringify({
    name: '@molecule/api-static-site',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './annotated': { types: './dist/annotated.d.ts', import: './dist/annotated.js' },
    },
  })

  const marginNotesPkgJson = JSON.stringify({
    name: '@molecule/app-margin-notes-html',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' },
    },
  })

  const articlePkgJson = JSON.stringify({
    name: '@molecule/api-resource-article',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './express': { types: './dist/router.d.ts', import: './dist/router.js' },
    },
  })

  it('preserves exact subpath identity for api-static-site/dist/annotated.d.ts and app-margin-notes-html/dist/testing.d.ts', async () => {
    const files: Record<string, string> = {
      '/test/node_modules/@molecule/api-static-site/package.json': staticSitePkgJson,
      '/test/node_modules/@molecule/api-static-site/dist/annotated.d.ts': makeSizedSource(
        46_000,
        'prepareAnnotatedDocument',
      ),
      '/test/node_modules/@molecule/app-margin-notes-html/package.json': marginNotesPkgJson,
      '/test/node_modules/@molecule/app-margin-notes-html/dist/testing.d.ts': makeSizedSource(
        40_000,
        'assertMarginNotesDesktopGeometry',
      ),
    }
    const readFile = buildTools(makeBackend(files)).find((t) => t.name === 'read_file')!

    const annotatedDts = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-static-site/dist/annotated.d.ts',
      offset: 1,
      limit: 120,
    })) as ReadResult
    expect(annotatedDts.distNote).toContain(
      'read_molecule_doc("@molecule/api-static-site/annotated")',
    )
    expect(annotatedDts.distNote).not.toContain('read_molecule_doc("@molecule/api-static-site")')
    expect(annotatedDts.distNote).not.toMatch(/generated from/i)
    expect(annotatedDts.distNote).not.toContain('README')
    expect(annotatedDts.distNote).not.toContain('\u2014')
    expect(annotatedDts.note).toContain('Next window: offset 121, limit 120')
    expect(annotatedDts.note).not.toContain('fits in ONE call')
    expect(annotatedDts.note).not.toContain('no offset/limit')
    expect(annotatedDts.note).not.toContain('\u2014')

    const testingDts = (await readFile.execute({
      path: '/test/node_modules/@molecule/app-margin-notes-html/dist/testing.d.ts',
      offset: 1,
      limit: 80,
    })) as ReadResult
    expect(testingDts.distNote).toContain(
      'read_molecule_doc("@molecule/app-margin-notes-html/testing")',
    )
    expect(testingDts.distNote).not.toContain(
      'read_molecule_doc("@molecule/app-margin-notes-html")',
    )
    expect(testingDts.distNote).not.toMatch(/generated from/i)
    expect(testingDts.distNote).not.toContain('\u2014')
    expect(testingDts.note).toContain('Next window: offset 81, limit 80')
    expect(testingDts.note).not.toContain('fits in ONE call')
  })

  it('never recommends rereading a 55 KB compiled .js dist file whole while preserving targeted and explicit implementation reads', async () => {
    const compiled55Kb = makeSizedSource(55_000, 'compiledImpl')
    const files: Record<string, string> = {
      '/test/node_modules/@molecule/api-static-site/package.json': staticSitePkgJson,
      '/test/node_modules/@molecule/api-static-site/dist/annotated.js': compiled55Kb,
    }
    const readFile = buildTools(makeBackend(files)).find((t) => t.name === 'read_file')!

    // Windowed read: points at exact subpath docs + symbols, keeps targeted reads bounded, zero self-contradiction.
    const w1 = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-static-site/dist/annotated.js',
      offset: 1,
      limit: 60,
    })) as ReadResult
    expect(w1.truncated).toBe(true)
    expect(w1.lines).toBe(60)
    expect(w1.distNote).toContain('read_molecule_doc("@molecule/api-static-site/annotated")')
    expect(w1.distNote).toContain('symbols')
    expect(w1.distNote).toContain('runtime implementation details')
    expect(w1.distNote).not.toMatch(/matching \.d\.ts file/i)
    expect(w1.distNote).not.toContain('\u2014')
    expect(w1.note).toContain('Next window: offset 61, limit 60')
    expect(w1.note).not.toContain('fits in ONE call')
    expect(w1.note).not.toContain('read it again with no offset/limit')
    expect(w1.note).not.toContain('\u2014')

    // Second sequential page on compiled dist stays bounded instead of auto-dumping the entire compiled file.
    const w2 = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-static-site/dist/annotated.js',
      offset: 61,
      limit: 60,
    })) as ReadResult
    expect(w2.truncated).toBe(true)
    expect(w2.lines).toBe(60)
    expect(w2.note).toContain('Next window: offset 121, limit 60')
    expect(w2.note).not.toContain('not paged')

    // Explicit full-file implementation read still works when specifically requested (no offset/limit).
    const explicitFull = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-static-site/dist/annotated.js',
    })) as ReadResult
    expect(explicitFull.error).toBeUndefined()
    expect(explicitFull.content).toContain('compiledImpl_1')
    expect(explicitFull.distNote).toContain(
      'read_molecule_doc("@molecule/api-static-site/annotated")',
    )
  })

  it('resolves renamed subpath exports and internal dist modules accurately from package.json exports', async () => {
    const files: Record<string, string> = {
      '/test/node_modules/@molecule/api-resource-article/package.json': articlePkgJson,
      '/test/node_modules/@molecule/api-resource-article/dist/router.js': 'export const r = 1\n',
      '/test/node_modules/@molecule/api-resource-article/dist/service.js': 'export const s = 1\n',
    }
    const readFile = buildTools(makeBackend(files)).find((t) => t.name === 'read_file')!

    const routerRead = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-resource-article/dist/router.js',
    })) as ReadResult
    expect(routerRead.distNote).toContain(
      'read_molecule_doc("@molecule/api-resource-article/express")',
    )
    expect(routerRead.distNote).not.toContain('read_molecule_doc("@molecule/api-resource-article")')

    const internalRead = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-resource-article/dist/service.js',
    })) as ReadResult
    expect(internalRead.distNote).toContain('read_molecule_doc("@molecule/api-resource-article")')
    expect(internalRead.distNote).not.toContain('/service')
  })

  it('preserves subpath hints even without package.json and on ENOENT subpath misses', async () => {
    const directSubpathDts = moleculeDistReadNote(
      '/workspace/node_modules/@molecule/api-static-site/dist/annotated.d.ts',
    )
    expect(directSubpathDts).toContain('read_molecule_doc("@molecule/api-static-site/annotated")')
    expect(directSubpathDts).not.toMatch(/generated from/i)
    expect(directSubpathDts).not.toContain('\u2014')

    const directRootJs = moleculeDistReadNote(
      '/workspace/node_modules/@molecule/api-static-site/dist/index.js',
    )
    expect(directRootJs).toContain('read_molecule_doc("@molecule/api-static-site")')
    expect(directRootJs).not.toMatch(/matching \.d\.ts/i)
    expect(directRootJs).not.toContain('\u2014')

    const readFile = buildTools(
      makeBackend({
        '/test/node_modules/@molecule/api-static-site/package.json': staticSitePkgJson,
      }),
    ).find((t) => t.name === 'read_file')!
    const missingSubpath = (await readFile.execute({
      path: '/test/node_modules/@molecule/api-static-site/dist/annotated.d.ts',
    })) as ReadResult
    expect(missingSubpath.error).toContain(
      'read_molecule_doc("@molecule/api-static-site/annotated")',
    )
    expect(missingSubpath.error).not.toContain('\u2014')
  })

  it('leaves ordinary project-file reads unsteered with existing single-call and sequential paging behavior', async () => {
    const projectFile = makeSizedSource(20_000, 'projectHelper')
    const readFile = buildTools(makeBackend({ '/test/src/site-hooks.ts': projectFile })).find(
      (t) => t.name === 'read_file',
    )!

    const r1 = (await readFile.execute({
      path: '/test/src/site-hooks.ts',
      offset: 1,
      limit: 40,
    })) as ReadResult
    expect(r1.distNote).toBeUndefined()
    expect(r1.truncated).toBe(true)
    expect(r1.note).toContain('fits in ONE call')
    expect(r1.note).not.toContain('\u2014')

    const r2 = (await readFile.execute({
      path: '/test/src/site-hooks.ts',
      offset: 41,
      limit: 40,
    })) as ReadResult
    expect(r2.distNote).toBeUndefined()
    expect(r2.note).toContain('not paged')
    expect(r2.note).not.toContain('\u2014')
  })
})
