/**
 * Tests for the Mux provider's input validation.
 */
import { describe, expect, it } from 'vitest'

import type { TranscodeProfile } from '@molecule/api-media-streaming'

import {
  assertHttpUrl,
  assertMuxId,
  assertPlaylistSafe,
  assertSegmentIndex,
  assertTranscodeProfiles,
  classifyMediaInput,
} from '../validate.js'

const PROFILE: TranscodeProfile = {
  name: '720p',
  width: 1280,
  height: 720,
  videoBitrate: 2_500_000,
  audioBitrate: 128_000,
}

describe('assertMuxId', () => {
  it.each(['asset123', 'SqQnqz6s5MBuXGvJaUWdXuXM93J9Q2yv', 'a'.repeat(255)])('accepts %s', (id) => {
    expect(assertMuxId(id, 'asset id')).toBe(id)
  })

  it.each(['', '..', '../x', 'a/b', 'a?b', 'a#b', 'a b', 'a-b', 'a'.repeat(256), 42])(
    'rejects %j',
    (id) => {
      expect(() => assertMuxId(id as string, 'asset id')).toThrow(/Invalid asset id/)
    },
  )
})

describe('assertSegmentIndex', () => {
  it.each([0, 1, 999])('accepts %i', (index) => {
    expect(assertSegmentIndex(index)).toBe(index)
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1'])('rejects %j', (index) => {
    expect(() => assertSegmentIndex(index as number)).toThrow(/Invalid segment index/)
  })
})

describe('assertHttpUrl', () => {
  it.each(['https://cdn.example.com/a.mp4', 'http://cdn.example.com/a.mp4?x=1'])(
    'accepts %s',
    (url) => {
      expect(assertHttpUrl(url)).toBe(url)
    },
  )

  it.each(['ftp://cdn.example.com/a.mp4', 'mux://assets/abc', 'file:///etc/passwd', 'nope'])(
    'rejects %s',
    (url) => {
      expect(() => assertHttpUrl(url)).toThrow(/Invalid media URL/)
    },
  )
})

describe('classifyMediaInput', () => {
  it('classifies a non-empty Buffer as bytes', () => {
    const bytes = Buffer.from('video')
    expect(classifyMediaInput(bytes)).toEqual({ kind: 'bytes', bytes })
  })

  it.each(['https://cdn.example.com/a.mp4', 'HTTP://cdn.example.com/a.mp4'])(
    'classifies %s as a URL',
    (url) => {
      expect(classifyMediaInput(url)).toEqual({ kind: 'url', url })
    },
  )

  it('classifies an absolute path as a file', () => {
    expect(classifyMediaInput('/srv/media/a.mp4')).toEqual({
      kind: 'file',
      path: '/srv/media/a.mp4',
    })
  })

  it.each([
    [Buffer.alloc(0), /Buffer is empty/],
    ['', /expected a Buffer/],
    ['relative/a.mp4', /local absolute file path/],
    ['file:///etc/passwd', /local absolute file path/],
    ['data:video/mp4;base64,AA', /local absolute file path/],
    ['mux://assets/abc', /local absolute file path/],
    ['C:\\videos\\a.mp4', /local absolute file path/],
    ['https://', /Invalid media URL/],
  ])('rejects %j', (input, message) => {
    expect(() => classifyMediaInput(input)).toThrow(message)
  })
})

describe('assertTranscodeProfiles', () => {
  it('accepts well-formed profiles', () => {
    const profiles = [
      PROFILE,
      { ...PROFILE, name: '1080p', width: 1920, height: 1080, codec: 'h264' },
    ]
    expect(assertTranscodeProfiles(profiles)).toBe(profiles)
  })

  it.each([
    ['an empty list', [], /at least one profile/],
    ['a blank name', [{ ...PROFILE, name: '  ' }], /profile name/],
    ['a quoted name', [{ ...PROFILE, name: 'a"b' }], /profile name/],
    ['a multi-line name', [{ ...PROFILE, name: 'a\nb' }], /profile name/],
    ['a zero width', [{ ...PROFILE, width: 0 }], /width must be a positive integer/],
    ['a fractional height', [{ ...PROFILE, height: 719.5 }], /height must be a positive integer/],
    ['a negative video bitrate', [{ ...PROFILE, videoBitrate: -1 }], /videoBitrate/],
    ['a NaN audio bitrate', [{ ...PROFILE, audioBitrate: Number.NaN }], /audioBitrate/],
  ])('rejects %s', (_label, profiles, message) => {
    expect(() => assertTranscodeProfiles(profiles as TranscodeProfile[])).toThrow(message)
  })
})

describe('assertPlaylistSafe', () => {
  it('accepts a plain URI and rejects quotes or line breaks', () => {
    expect(assertPlaylistSafe('https://a.mux.com/x.ts?y=1', 'segment uri')).toBe(
      'https://a.mux.com/x.ts?y=1',
    )
    expect(() => assertPlaylistSafe('a\rb', 'segment uri')).toThrow(/Invalid segment uri/)
    expect(() => assertPlaylistSafe('a"b', 'segment uri')).toThrow(/Invalid segment uri/)
  })
})
