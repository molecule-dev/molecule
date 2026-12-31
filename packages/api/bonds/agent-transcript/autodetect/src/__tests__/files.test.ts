import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { prepareTranscriptArtifacts, readTranscriptFiles } from '../files.js'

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
  })
})
