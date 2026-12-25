import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { readTranscriptFiles } from '../files.js'

const SAMPLE_CHAT = [
  'Model: deepseek-chat',
  '',
  '## User',
  'Write an introduction.',
  '',
  '## Assistant (deepseek-chat)',
  'Here is a clear introduction explaining how static builds verify provenance.',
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
})
