import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  prepareTranscriptArtifacts,
  provider as autodetect,
  readTranscriptFiles,
  resolveTranscriptFilePath,
} from '../index.js'

const SAMPLE_CHAT = [
  'Model: deepseek-chat',
  '',
  '## User',
  'Write an introduction.',
  '',
  '## Assistant (deepseek-chat)',
  'Here is a clear introduction explaining how static builds verify provenance.',
].join('\n')

const SECOND_MODEL_CHAT = [
  'Model: claude-sonnet-4',
  '',
  '## User',
  'Summarize deployment checks.',
  '',
  '## Assistant (claude-sonnet-4)',
  'Deployment checks verify staged links, assets, and secret redaction before swap.',
].join('\n')

const dirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mol-transcript-files-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('readTranscriptFiles', () => {
  it('loads explicitly declared transcript files inside the base directory', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'session.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'unlisted-secret.md'), SAMPLE_CHAT)

    const files = readTranscriptFiles(dir, ['session.md'])
    expect(files).toHaveLength(1)
    expect(files[0].fileName).toBe('session.md')
    expect(files[0].session.turns).toHaveLength(2)
  })

  it('rejects path traversal, absolute paths, backslashes, NUL bytes, and symlink escapes', () => {
    const root = makeDir()
    const base = join(root, 'transcripts')
    mkdirSync(base)
    writeFileSync(join(root, 'outside.md'), SAMPLE_CHAT)
    symlinkSync(join(root, 'outside.md'), join(base, 'escape.md'))

    expect(() => readTranscriptFiles(base, ['../outside.md'])).toThrow(/forbidden/i)
    expect(() => readTranscriptFiles(base, ['/etc/passwd'])).toThrow(/forbidden/i)
    expect(() => readTranscriptFiles(base, ['sub\\file.md'])).toThrow(/forbidden/i)
    expect(() => readTranscriptFiles(base, ['bad\0.md'])).toThrow(/forbidden/i)
    expect(() => readTranscriptFiles(base, ['escape.md'])).toThrow(/outside base directory/i)
  })

  it('rejects duplicate names, missing declared files, and unrecognized declared files loudly', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'session.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'notes.txt'), 'just plain notes, not a transcript')

    expect(() => readTranscriptFiles(dir, ['session.md', 'session.md'])).toThrow(/Duplicate/i)
    expect(() => readTranscriptFiles(dir, ['missing.md'])).toThrow(/not found/i)
    expect(() => readTranscriptFiles(dir, ['notes.txt'])).toThrow(/Unrecognized transcript/i)
    expect(readTranscriptFiles(dir, ['notes.txt'], { strict: false })).toEqual([])
  })

  it('keeps undeclared sibling and nested files strictly private and preserves multiple model identities', () => {
    const dir = makeDir()
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'draft-a.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'nested', 'draft-b.md'), SECOND_MODEL_CHAT)
    writeFileSync(join(dir, 'private-scratch.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'nested', 'private-notes.md'), SECOND_MODEL_CHAT)

    const loaded = readTranscriptFiles(dir, ['draft-a.md', 'nested/draft-b.md'])
    const artifacts = prepareTranscriptArtifacts(loaded)

    expect(artifacts.map((a) => a.outputName)).toEqual(['draft-a.md', 'nested/draft-b.md'])
    expect(artifacts.map((a) => a.session.model)).toEqual(['deepseek-chat', 'claude-sonnet-4'])
    expect(artifacts.some((a) => a.fileName.includes('private'))).toBe(false)
    expect(Object.isFrozen(artifacts)).toBe(true)
    expect(Object.isFrozen(artifacts[0])).toBe(true)

    // Empty declaration never reads or publishes any file from a populated directory.
    expect(readTranscriptFiles(dir, [])).toEqual([])
    expect(prepareTranscriptArtifacts([])).toEqual([])
  })

  it('rejects duplicate, case-colliding, and escaping output names in prepareTranscriptArtifacts', () => {
    const dir = makeDir()
    mkdirSync(join(dir, 'a'), { recursive: true })
    mkdirSync(join(dir, 'b'), { recursive: true })
    writeFileSync(join(dir, 'a', 'session.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'b', 'session.md'), SECOND_MODEL_CHAT)
    writeFileSync(join(dir, 'Session.md'), SAMPLE_CHAT)
    writeFileSync(join(dir, 'session.md'), SECOND_MODEL_CHAT)

    // Flattening nested declared files that share a basename rejects the duplicate output name.
    const nested = readTranscriptFiles(dir, ['a/session.md', 'b/session.md'])
    expect(prepareTranscriptArtifacts(nested).map((a) => a.outputName)).toEqual([
      'a/session.md',
      'b/session.md',
    ])
    expect(() =>
      prepareTranscriptArtifacts(nested, { outputName: (file) => basename(file.fileName) }),
    ).toThrow(/Duplicate transcript output name "session\.md"/)

    // Case-insensitive collisions (Session.md vs session.md) are rejected too.
    const casePair = readTranscriptFiles(dir, ['Session.md', 'session.md'])
    expect(() => prepareTranscriptArtifacts(casePair)).toThrow(/Duplicate transcript output name/i)

    // Escaping or invalid custom output names are rejected loudly.
    expect(() => prepareTranscriptArtifacts(nested, { outputName: () => '../escape.md' })).toThrow(
      /forbidden/i,
    )
    expect(() =>
      prepareTranscriptArtifacts(nested, { outputName: () => '/abs/session.md' }),
    ).toThrow(/forbidden/i)
    expect(() =>
      prepareTranscriptArtifacts(nested, { outputName: () => 'sub\\session.md' }),
    ).toThrow(/forbidden/i)
    expect(() => prepareTranscriptArtifacts(nested, { outputName: () => 'bad\0name.md' })).toThrow(
      /forbidden/i,
    )
  })

  it('resolves mixed bare and prefixed declared paths independently across explicit permitted roots without mutating shared roots', () => {
    const sharedRoot = makeDir()
    const postDir = join(sharedRoot, 'post-slug')
    const sharedSubdir = join(sharedRoot, 'shared')
    mkdirSync(postDir, { recursive: true })
    mkdirSync(sharedSubdir, { recursive: true })

    writeFileSync(join(postDir, 'session-a.txt'), SAMPLE_CHAT)
    writeFileSync(join(postDir, 'session-b.md'), SECOND_MODEL_CHAT)
    writeFileSync(join(postDir, 'session-c.md'), SAMPLE_CHAT)
    writeFileSync(join(sharedSubdir, 'session-d.md'), SECOND_MODEL_CHAT)
    // Undeclared files in both roots stay strictly private.
    writeFileSync(join(postDir, 'private-a.md'), SAMPLE_CHAT)
    writeFileSync(join(sharedRoot, 'private-root.md'), SAMPLE_CHAT)

    const roots = [postDir, sharedRoot] as const
    // Interleave bare and prefixed paths: resolving a prefixed path against sharedRoot MUST NOT
    // mutate roots for subsequent bare sibling entries.
    const loaded = readTranscriptFiles(roots, [
      'session-a.txt',
      'post-slug/session-b.md',
      'session-c.md',
      'shared/session-d.md',
    ])

    expect(loaded.map((f) => f.fileName)).toEqual([
      'session-a.txt',
      'post-slug/session-b.md',
      'session-c.md',
      'shared/session-d.md',
    ])
    expect(loaded.map((f) => f.path)).toEqual([
      realpathSync(join(postDir, 'session-a.txt')),
      realpathSync(join(postDir, 'session-b.md')),
      realpathSync(join(postDir, 'session-c.md')),
      realpathSync(join(sharedSubdir, 'session-d.md')),
    ])
    expect(loaded.map((f) => f.session.model)).toEqual([
      'deepseek-chat',
      'claude-sonnet-4',
      'deepseek-chat',
      'claude-sonnet-4',
    ])

    // Duplicate resolution to the exact same underlying file via bare + prefixed forms fails loudly.
    expect(() => readTranscriptFiles(roots, ['session-a.txt', 'post-slug/session-a.txt'])).toThrow(
      /resolves to the same file/i,
    )

    // Flat outputName collisions (including case-insensitive) fail loudly in prepareTranscriptArtifacts.
    writeFileSync(join(sharedSubdir, 'SESSION-A.txt'), SECOND_MODEL_CHAT)
    const mixedCaseCollision = readTranscriptFiles(roots, ['session-a.txt', 'shared/SESSION-A.txt'])
    expect(() =>
      prepareTranscriptArtifacts(mixedCaseCollision, {
        outputName: (file) => basename(file.fileName),
      }),
    ).toThrow(/Duplicate transcript output name/i)
  })

  it('enforces per-root symlink containment, broken-symlink rejection, and traversal checks across multiple permitted roots', () => {
    const outer = makeDir()
    const sharedRoot = join(outer, 'transcripts')
    const postDir = join(sharedRoot, 'post-slug')
    const otherPostDir = join(sharedRoot, 'other-post')
    mkdirSync(postDir, { recursive: true })
    mkdirSync(otherPostDir, { recursive: true })

    writeFileSync(join(outer, 'outside-secret.md'), SAMPLE_CHAT)
    writeFileSync(join(otherPostDir, 'other-secret.md'), SECOND_MODEL_CHAT)
    writeFileSync(join(sharedRoot, 'legit-fallback.md'), SAMPLE_CHAT)

    // Symlink in postDir escaping outside ALL permitted roots.
    symlinkSync(join(outer, 'outside-secret.md'), join(postDir, 'escape-outer.md'))
    // Symlink in postDir escaping to a sibling directory under sharedRoot (outside postDir!).
    symlinkSync(join(otherPostDir, 'other-secret.md'), join(postDir, 'escape-sibling.md'))
    // Broken symlink in postDir sharing name with a file in sharedRoot must reject, never fall through.
    symlinkSync(join(outer, 'does-not-exist.md'), join(postDir, 'legit-fallback.md'))
    // Symlink in sharedRoot escaping outside sharedRoot.
    symlinkSync(join(outer, 'outside-secret.md'), join(sharedRoot, 'root-escape.md'))

    const roots = [postDir, sharedRoot]

    expect(() => readTranscriptFiles(roots, ['escape-outer.md'])).toThrow(/outside base directory/i)
    expect(() => readTranscriptFiles(roots, ['escape-sibling.md'])).toThrow(
      /outside base directory/i,
    )
    expect(() => readTranscriptFiles(roots, ['legit-fallback.md'])).toThrow(/broken/i)
    expect(() => readTranscriptFiles(roots, ['root-escape.md'])).toThrow(/outside base directory/i)

    // Nested traversal, Windows drive prefixes, backslashes, leading /, empty/dot segments, and NUL bytes.
    for (const badPath of [
      'post-slug/../other-post/other-secret.md',
      '../outside-secret.md',
      '/etc/passwd',
      'C:session.txt',
      'C:/session.txt',
      'post-slug\\session.txt',
      './session.txt',
      'post-slug//session.txt',
      'session\0.txt',
    ]) {
      expect(() => resolveTranscriptFilePath(roots, badPath), badPath).toThrow(/forbidden/i)
    }

    // Missing first root still resolves cleanly against an existing second permitted root.
    const missingFirst = join(sharedRoot, 'nonexistent-post')
    const resolved = resolveTranscriptFilePath(
      [missingFirst, sharedRoot],
      'other-post/other-secret.md',
    )
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(resolved).toEqual({
      fileName: 'other-post/other-secret.md',
      path: realpathSync(join(otherPostDir, 'other-secret.md')),
      root: realpathSync(sharedRoot),
    })

    // All missing roots, empty roots array, non-directory root, or invalid root strings fail loudly.
    expect(() =>
      resolveTranscriptFilePath([missingFirst, join(outer, 'also-missing')], 'session.md'),
    ).toThrow(/None of the permitted transcript directories exist/i)
    expect(() => readTranscriptFiles([], ['session.md'])).toThrow(
      /At least one permitted transcript root/i,
    )
    expect(() => resolveTranscriptFilePath(join(outer, 'outside-secret.md'), 'session.md')).toThrow(
      /not a directory/i,
    )
    expect(() => resolveTranscriptFilePath(['   '], 'session.md')).toThrow(
      /Invalid transcript root directory/i,
    )
    expect(() => resolveTranscriptFilePath(['bad\0dir'], 'session.md')).toThrow(
      /Invalid transcript root directory/i,
    )
  })

  it('deeply freezes prepared transcript artifacts including nested session, turns, and file writes', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'session.md'), SAMPLE_CHAT)

    const loaded = readTranscriptFiles(dir, ['session.md'])
    loaded[0]!.session.turns[1]!.files.push({
      path: 'src/app.ts',
      kind: 'create',
      text: 'export const x = 1\n',
      complete: true,
    })

    const artifacts = prepareTranscriptArtifacts(loaded)

    // Mutate caller's loaded objects after prepareTranscriptArtifacts().
    loaded[0]!.text = 'tampered text'
    loaded[0]!.session.model = 'tampered-model'
    loaded[0]!.session.turns[0]!.text = 'tampered prompt'
    loaded[0]!.session.turns[1]!.files[0]!.text = 'tampered file'

    expect(Object.isFrozen(artifacts)).toBe(true)
    expect(Object.isFrozen(artifacts[0])).toBe(true)
    expect(Object.isFrozen(artifacts[0]!.session)).toBe(true)
    expect(Object.isFrozen(artifacts[0]!.session.turns)).toBe(true)
    expect(Object.isFrozen(artifacts[0]!.session.turns[0])).toBe(true)
    expect(Object.isFrozen(artifacts[0]!.session.turns[1]!.files)).toBe(true)
    expect(Object.isFrozen(artifacts[0]!.session.turns[1]!.files[0])).toBe(true)

    expect(artifacts[0]!.text).toBe(SAMPLE_CHAT)
    expect(artifacts[0]!.session.model).toBe('deepseek-chat')
    expect(artifacts[0]!.session.turns[0]!.text).toBe('Write an introduction.')
    expect(artifacts[0]!.session.turns[1]!.files[0]!.text).toBe('export const x = 1\n')

    expect(() => {
      ;(artifacts as unknown as unknown[]).push({})
    }).toThrow(TypeError)
    expect(() => {
      ;(artifacts[0] as unknown as { outputName: string }).outputName = 'mutated.md'
    }).toThrow(TypeError)
    expect(() => {
      ;(artifacts[0]!.session as { model?: string }).model = 'mutated'
    }).toThrow(TypeError)
  })

  it('exposes detect()/read() (never canRead()) and supports custom outputName mapping with zero em-dashes in docs', () => {
    const dir = makeDir()
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'session-a.md'), SAMPLE_CHAT)

    // Reader exposes detect() and read(), not canRead().
    expect(typeof autodetect.detect).toBe('function')
    expect(typeof autodetect.read).toBe('function')
    expect('canRead' in autodetect).toBe(false)
    expect(autodetect.detect({ text: SAMPLE_CHAT, fileName: 'nested/session-a.md' })).toBe(true)
    expect(
      autodetect.read({ text: SAMPLE_CHAT, fileName: 'nested/session-a.md' }).turns,
    ).toHaveLength(2)

    // Custom outputName flattens nested declared filenames cleanly.
    const loaded = readTranscriptFiles(dir, ['nested/session-a.md'])
    const flattened = prepareTranscriptArtifacts(loaded, {
      outputName: ({ fileName }) => basename(fileName),
    })
    expect(flattened.map((a) => a.outputName)).toEqual(['session-a.md'])

    // Top-level JSDoc stays concise (no 6 KB example bloat) and documents detect/read,
    // transcriptsDir relative resolution, and outputName with zero em-dashes.
    const srcDir = join(dirname(__filename), '..')
    for (const file of ['index.ts', 'files.ts']) {
      const src = readFileSync(join(srcDir, file), 'utf8')
      expect(src, file).not.toContain('\u2014')
      expect(src, file).toContain('detect')
      expect(src, file).toContain('outputName')
      expect(src, file).toContain('transcriptsDir')
    }
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const exampleMatches = [
      ...indexSrc.matchAll(/@example\s*\n\s*\*\s*```(?:typescript|ts)\n([\s\S]*?)```/g),
    ]
    const totalExampleChars = exampleMatches.reduce(
      (sum, m) => sum + (m[1]?.replace(/^\s*\*\s?/gm, '').trim().length ?? 0),
      0,
    )
    expect(totalExampleChars).toBeLessThan(3_200)
  })
})
