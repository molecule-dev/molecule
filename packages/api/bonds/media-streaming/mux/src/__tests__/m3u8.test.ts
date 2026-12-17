/**
 * Tests for M3U8 generation and parsing.
 */
import { describe, expect, it } from 'vitest'

import {
  generateMasterPlaylist,
  generateMediaPlaylist,
  parseMasterPlaylist,
  parseMediaPlaylist,
} from '../m3u8.js'

describe('generateMediaPlaylist', () => {
  it('generates a VOD playlist', () => {
    expect(
      generateMediaPlaylist([
        { index: 0, duration: 6, uri: 'seg-000.ts' },
        { index: 1, duration: 4.2, uri: 'seg-001.ts' },
      ]),
    ).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:6.000000,',
        'seg-000.ts',
        '#EXTINF:4.200000,',
        'seg-001.ts',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
    )
  })

  it('honors version, sequence, type and a larger target duration', () => {
    const playlist = generateMediaPlaylist([{ index: 0, duration: 2, uri: 'a.ts' }], {
      version: 7,
      mediaSequence: 5,
      playlistType: 'event',
      targetDuration: 10,
    })

    expect(playlist).toContain('#EXT-X-VERSION:7')
    expect(playlist).toContain('#EXT-X-MEDIA-SEQUENCE:5')
    expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:EVENT')
    expect(playlist).toContain('#EXT-X-TARGETDURATION:10')
  })

  it('raises a too-small target duration to the longest segment, rounded up', () => {
    const playlist = generateMediaPlaylist([{ index: 0, duration: 6.01, uri: 'a.ts' }], {
      targetDuration: 4,
    })

    expect(playlist).toContain('#EXT-X-TARGETDURATION:7')
  })

  it('handles an empty segment list', () => {
    expect(generateMediaPlaylist([])).toContain('#EXT-X-TARGETDURATION:0')
  })

  it('refuses a segment URI that would inject playlist lines', () => {
    expect(() =>
      generateMediaPlaylist([{ index: 0, duration: 1, uri: 'a.ts\n#EXT-X-KEY:METHOD=NONE' }]),
    ).toThrow(/Invalid segment uri/)
  })
})

describe('generateMasterPlaylist', () => {
  it('lists every variant with bandwidth, resolution and name', () => {
    expect(
      generateMasterPlaylist([
        { profile: '720p', uri: '720p/index.m3u8', width: 1280, height: 720, bitrate: 2_500_000 },
        {
          profile: '1080p',
          uri: '1080p/index.m3u8',
          width: 1920,
          height: 1080,
          bitrate: 5_000_000,
        },
      ]),
    ).toBe(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,NAME="720p"',
        '720p/index.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,NAME="1080p"',
        '1080p/index.m3u8',
        '',
      ].join('\n'),
    )
  })

  it('refuses a profile name that would break the NAME attribute', () => {
    expect(() =>
      generateMasterPlaylist([
        { profile: 'x",CODECS="evil', uri: 'a.m3u8', width: 1, height: 1, bitrate: 1 },
      ]),
    ).toThrow(/Invalid variant profile name/)
  })
})

describe('parseMasterPlaylist', () => {
  it('parses variants with quoted attributes and resolves relative URIs', () => {
    const content = [
      '#EXTM3U',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=640x360',
      'low/index.m3u8?token=a',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,CLOSED-CAPTIONS=NONE',
      'https://manifest.mux.com/high.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=100000',
      '#EXT-X-ENDLIST',
    ].join('\r\n')

    expect(parseMasterPlaylist(content, 'https://stream.mux.com/play123.m3u8')).toEqual([
      {
        uri: 'https://stream.mux.com/low/index.m3u8?token=a',
        bandwidth: 800_000,
        resolution: { width: 640, height: 360 },
      },
      {
        uri: 'https://manifest.mux.com/high.m3u8',
        bandwidth: 4_500_000,
        resolution: { width: 1920, height: 1080 },
      },
    ])
  })

  it('defaults a missing bandwidth to 0 and omits a missing resolution', () => {
    expect(
      parseMasterPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:NAME="x"\nv.m3u8\n', 'https://a.mux.com/'),
    ).toEqual([{ uri: 'https://a.mux.com/v.m3u8', bandwidth: 0 }])
  })
})

describe('parseMediaPlaylist', () => {
  it('parses segments, skips unrelated tags, and resolves relative URIs', () => {
    const content = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:5',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:5.005,',
      '#EXT-X-PROGRAM-DATE-TIME:2026-12-17T10:00:00Z',
      'chunk/0.m4s?t=1',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:2.5,title',
      'https://chunk.mux.com/1.m4s',
      'orphan-without-extinf.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n')

    expect(parseMediaPlaylist(content, 'https://manifest.mux.com/tok/rendition.m3u8')).toEqual({
      initSegmentUri: 'https://manifest.mux.com/tok/init.mp4',
      segments: [
        { index: 0, duration: 5.005, uri: 'https://manifest.mux.com/tok/chunk/0.m4s?t=1' },
        { index: 1, duration: 2.5, uri: 'https://chunk.mux.com/1.m4s' },
      ],
    })
  })

  it('returns no segments for an empty playlist', () => {
    expect(parseMediaPlaylist('#EXTM3U\n#EXT-X-ENDLIST\n', 'https://a.mux.com/')).toEqual({
      segments: [],
    })
  })
})
