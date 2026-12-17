/**
 * Tests for entry-path normalization and collision detection (Zip Slip defense).
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { ArchiveError } from '../errors.js'
import { ArchivePathSet, normalizeArchivePath } from '../paths.js'

/** 'resume/unicode.txt' with accented letters, built from code points so the source stays ASCII. */
const LATIN_PATH = `r${String.fromCodePoint(0xe9)}sum${String.fromCodePoint(0xe9)}/${String.fromCodePoint(0xfc)}n${String.fromCodePoint(0xef)}c${String.fromCodePoint(0xf6)}d${String.fromCodePoint(0xe9)}.txt`

const expectUnsafe = (path: string, reason: RegExp): void => {
  let caught: unknown
  try {
    normalizeArchivePath(path)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ArchiveError)
  const archiveError = caught as ArchiveError
  expect(archiveError.code).toBe('unsafe-path')
  expect(archiveError.statusCode).toBe(400)
  expect(archiveError.entryPath).toBe(path)
  expect(archiveError.message).toMatch(reason)
}

describe('normalizeArchivePath', () => {
  it.each([
    ['file.txt', 'file.txt'],
    ['a/b/c.txt', 'a/b/c.txt'],
    ['a/b/', 'a/b'],
    ['./a/./b.txt', 'a/b.txt'],
    ['a//b.txt', 'a/b.txt'],
    ['.hidden/.env', '.hidden/.env'],
    ['notes..txt', 'notes..txt'],
    ['..foo/bar', '..foo/bar'],
    ['12:30 notes.txt', '12:30 notes.txt'],
    [LATIN_PATH, LATIN_PATH],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeArchivePath(input)).toBe(expected)
  })

  it.each(['/etc/passwd', '/', '//server/share/file.txt'])(
    'refuses the absolute path %j',
    (path) => {
      expectUnsafe(path, /absolute path/)
    },
  )

  it.each(['C:/Windows/win.ini', 'c:foo.txt', 'Z:'])('refuses the drive-letter path %j', (path) => {
    expectUnsafe(path, /drive letter/)
  })

  it.each(['C:\\Windows\\win.ini', '\\\\unc\\share\\x', 'a\\..\\..\\b', 'dir\\file.txt'])(
    'refuses the backslash path %j',
    (path) => {
      expectUnsafe(path, /backslash/)
    },
  )

  it.each(['../evil.sh', 'a/../../evil.sh', 'a/b/..', 'a/../b', '..'])(
    'refuses the traversal path %j',
    (path) => {
      expectUnsafe(path, /segment "\.\."/)
    },
  )

  it.each(['.../x', 'a/.. /b', 'a/ /b', '. ./x'])(
    'refuses %j, a segment Windows trims to .. or nothing',
    (path) => {
      expectUnsafe(path, /segment/)
    },
  )

  it('refuses a NUL byte', () => {
    expectUnsafe(`safe.txt${String.fromCharCode(0)}.exe`, /control character/)
  })

  it.each([0x01, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f])('refuses the control character 0x%s', (code) => {
    expectUnsafe(`a${String.fromCharCode(code)}b`, /control character/)
  })

  it.each([
    ['a lone high surrogate', `a${String.fromCharCode(0xd800)}b`],
    ['a lone low surrogate', `a${String.fromCharCode(0xdc00)}b`],
    ['a trailing high surrogate', `a${String.fromCharCode(0xd83d)}`],
  ])('refuses malformed Unicode (%s)', (_label, path) => {
    expectUnsafe(path, /malformed Unicode/)
  })

  it('accepts a well-formed surrogate pair', () => {
    const emoji = String.fromCodePoint(0x1f600)
    expect(normalizeArchivePath(`smile-${emoji}.txt`)).toBe(`smile-${emoji}.txt`)
  })

  it.each(['', './', '.', './/.'])('refuses %j, which names nothing', (path) => {
    expectUnsafe(path, /empty|names no file/)
  })

  it('throws a TypeError for a non-string', () => {
    expect(() => normalizeArchivePath(42 as unknown as string)).toThrow(TypeError)
  })

  it('quotes the refused path JSON-escaped in the message', () => {
    expectUnsafe(`../x${String.fromCharCode(0x1b)}[31m`, /"\.\.\/x\\u001b\[31m"/)
  })
})

describe('ArchivePathSet', () => {
  const expectDuplicate = (set: ArchivePathSet, path: string, isDirectory: boolean): void => {
    let caught: unknown
    try {
      set.add(path, isDirectory)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ArchiveError)
    expect((caught as ArchiveError).code).toBe('duplicate-path')
    expect((caught as ArchiveError).entryPath).toBe(path)
  }

  it('accepts distinct files, explicit directories and their contents in any order', () => {
    const set = new ArchivePathSet()
    set.add('a/b.txt', false)
    set.add('a', true)
    set.add('a/c', true)
    set.add('a/c/d.txt', false)
    set.add('e.txt', false)
  })

  it('refuses the same file twice', () => {
    const set = new ArchivePathSet()
    set.add('a/b.txt', false)
    expectDuplicate(set, 'a/b.txt', false)
  })

  it('refuses paths that differ only in case', () => {
    const set = new ArchivePathSet()
    set.add('Docs/Readme.md', false)
    expectDuplicate(set, 'docs/README.md', false)
  })

  it('refuses paths that differ only in Unicode normalization', () => {
    const set = new ArchivePathSet()
    const composed = `caf${String.fromCodePoint(0xe9)}.txt`
    const decomposed = `cafe${String.fromCodePoint(0x301)}.txt`
    expect(composed).not.toBe(decomposed)
    set.add(composed, false)
    expectDuplicate(set, decomposed, false)
  })

  it('refuses the same directory twice', () => {
    const set = new ArchivePathSet()
    set.add('a', true)
    expectDuplicate(set, 'A', true)
  })

  it('refuses a file at a path an earlier entry uses as a directory', () => {
    const set = new ArchivePathSet()
    set.add('a/b.txt', false)
    expectDuplicate(set, 'a', false)
  })

  it('refuses a file at the path of an explicit directory', () => {
    const set = new ArchivePathSet()
    set.add('a', true)
    expectDuplicate(set, 'a', false)
  })

  it('refuses a directory at the path of a file', () => {
    const set = new ArchivePathSet()
    set.add('a', false)
    expectDuplicate(set, 'a', true)
  })

  it('handles very deep paths in linear time (no quadratic ancestor keys)', () => {
    const deep = Array.from({ length: 30_000 }, () => 'a').join('/')
    const set = new ArchivePathSet()
    const started = performance.now()
    for (let index = 0; index < 20; index += 1) set.add(`${deep}/f${index}`, false)
    expect(performance.now() - started).toBeLessThan(2000)
    expectDuplicate(set, `${deep}/F0`, false)
    expectDuplicate(set, deep, false)
  })

  it('records nothing for a refused entry', () => {
    const set = new ArchivePathSet()
    set.add('a', false)
    expectDuplicate(set, 'a/b/c', false)
    set.add('x/b/c', false)
    expectDuplicate(set, 'x/b', false)
  })

  it('refuses an entry under a path an earlier entry uses as a file', () => {
    const set = new ArchivePathSet()
    set.add('a', false)
    expectDuplicate(set, 'a/b/c.txt', false)
  })
})
