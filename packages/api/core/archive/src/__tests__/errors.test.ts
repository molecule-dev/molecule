/**
 * Tests for ArchiveError and its helpers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  ArchiveError,
  type ArchiveErrorCode,
  archiveErrorKey,
  isArchiveError,
  quoteArchivePath,
} from '../errors.js'

describe('ArchiveError', () => {
  it.each<[ArchiveErrorCode, number, string]>([
    ['unsafe-path', 400, 'archive.error.unsafePath'],
    ['duplicate-path', 400, 'archive.error.duplicatePath'],
    ['unsafe-entry-type', 400, 'archive.error.unsafeEntryType'],
    ['directory-not-allowed', 400, 'archive.error.directoryNotAllowed'],
    ['invalid-entry', 400, 'archive.error.invalidEntry'],
    ['too-many-entries', 413, 'archive.error.tooManyEntries'],
    ['entry-too-large', 413, 'archive.error.entryTooLarge'],
    ['archive-too-large', 413, 'archive.error.archiveTooLarge'],
    ['compression-ratio-exceeded', 413, 'archive.error.compressionRatioExceeded'],
    ['size-mismatch', 400, 'archive.error.sizeMismatch'],
    ['crc-mismatch', 400, 'archive.error.crcMismatch'],
    ['corrupt', 400, 'archive.error.corrupt'],
    ['unsupported', 415, 'archive.error.unsupported'],
  ])('tags %s with status %i and key %s', (code, statusCode, errorKey) => {
    const error = new ArchiveError(code, 'message')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ArchiveError')
    expect(error.code).toBe(code)
    expect(error.statusCode).toBe(statusCode)
    expect(error.errorKey).toBe(errorKey)
    expect(archiveErrorKey(code)).toBe(errorKey)
    expect(error.message).toBe('message')
    expect(error.entryPath).toBeUndefined()
    expect('cause' in error).toBe(false)
  })

  it('carries the entry path and the cause', () => {
    const cause = new Error('zlib failed')
    const error = new ArchiveError('corrupt', 'broken', { entryPath: 'a.txt', cause })
    expect(error.entryPath).toBe('a.txt')
    expect(error.cause).toBe(cause)
  })
})

describe('isArchiveError', () => {
  it('recognizes an ArchiveError, optionally by code', () => {
    const error = new ArchiveError('crc-mismatch', 'bad')
    expect(isArchiveError(error)).toBe(true)
    expect(isArchiveError(error, 'crc-mismatch')).toBe(true)
    expect(isArchiveError(error, 'corrupt')).toBe(false)
  })

  it('recognizes one from another copy of the package by name and code', () => {
    const foreign = Object.assign(new Error('bad'), { name: 'ArchiveError', code: 'corrupt' })
    expect(isArchiveError(foreign, 'corrupt')).toBe(true)
  })

  it('rejects other errors and values', () => {
    expect(isArchiveError(new Error('x'))).toBe(false)
    expect(isArchiveError(Object.assign(new Error('x'), { name: 'ArchiveError' }))).toBe(false)
    expect(
      isArchiveError(Object.assign(new Error('x'), { name: 'ArchiveError', code: 'toString' })),
    ).toBe(false)
    expect(isArchiveError({ name: 'ArchiveError', code: 'corrupt' })).toBe(false)
    expect(isArchiveError(undefined)).toBe(false)
  })
})

describe('quoteArchivePath', () => {
  it('JSON-escapes control characters', () => {
    expect(quoteArchivePath(`a${String.fromCharCode(0)}b`)).toBe('"a\\u0000b"')
  })

  it('shortens a long path', () => {
    const quoted = quoteArchivePath('x'.repeat(500))
    expect(quoted.length).toBeLessThan(210)
    expect(quoted.endsWith('…"')).toBe(true)
  })
})
