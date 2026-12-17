/**
 * Tests for the pure Mux playback helpers.
 */
import { describe, expect, it } from 'vitest'

import type { TranscodeProfile } from '@molecule/api-media-streaming'

import { MUX_IMAGE_BASE_URL, MUX_STREAM_BASE_URL } from '../constants.js'
import {
  getPlaybackUrl,
  getPublicPlaybackId,
  getThumbnailUrl,
  maxResolutionForProfile,
  resolutionTierForProfiles,
  toStreamStatus,
} from '../playback.js'
import type { MuxAsset, MuxRenditionResolution } from '../types.js'

/**
 * Builds a profile of the given size.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @returns The profile.
 */
const profile = (width: number, height: number): TranscodeProfile => ({
  name: `${width}x${height}`,
  width,
  height,
  videoBitrate: 1_000_000,
  audioBitrate: 128_000,
})

describe('getPlaybackUrl', () => {
  it('builds the public stream.mux.com HLS URL', () => {
    expect(MUX_STREAM_BASE_URL).toBe('https://stream.mux.com')
    expect(getPlaybackUrl('play123')).toBe('https://stream.mux.com/play123.m3u8')
  })

  it('adds max_resolution, min_resolution and rendition_order modifiers', () => {
    expect(
      getPlaybackUrl('play123', {
        maxResolution: '1080p',
        minResolution: '480p',
        renditionOrderDesc: true,
      }),
    ).toBe(
      'https://stream.mux.com/play123.m3u8?max_resolution=1080p&min_resolution=480p&rendition_order=desc',
    )
  })

  it('rejects a resolution Mux does not accept', () => {
    expect(() =>
      getPlaybackUrl('play123', { maxResolution: '600p' as MuxRenditionResolution }),
    ).toThrow(/Invalid max_resolution: expected one of 270p, 360p/)
  })

  it('rejects an unsafe playback id', () => {
    expect(() => getPlaybackUrl('play/../x')).toThrow(/Invalid playback id/)
  })

  it('uses a configured https or loopback stream base URL and refuses plain remote http', () => {
    expect(getPlaybackUrl('play123', { streamBaseUrl: 'https://cdn.example.com/mux/' })).toBe(
      'https://cdn.example.com/mux/play123.m3u8',
    )
    expect(getPlaybackUrl('play123', { streamBaseUrl: 'http://localhost:4010' })).toBe(
      'http://localhost:4010/play123.m3u8',
    )
    expect(() => getPlaybackUrl('play123', { streamBaseUrl: 'http://cdn.example.com' })).toThrow(
      /Mux streamBaseUrl must be an https URL/,
    )
  })
})

describe('getThumbnailUrl', () => {
  it('builds a jpg thumbnail URL by default', () => {
    expect(MUX_IMAGE_BASE_URL).toBe('https://image.mux.com')
    expect(getThumbnailUrl('play123')).toBe('https://image.mux.com/play123/thumbnail.jpg')
  })

  it('adds time, width, height and format', () => {
    expect(getThumbnailUrl('play123', { time: 2.5, width: 640, height: 360, format: 'webp' })).toBe(
      'https://image.mux.com/play123/thumbnail.webp?time=2.5&width=640&height=360',
    )
  })

  it.each([
    [{ time: -1 }, /thumbnail time/],
    [{ time: Number.NaN }, /thumbnail time/],
    [{ width: 0 }, /thumbnail width/],
    [{ height: 10.5 }, /thumbnail height/],
  ])('rejects %o', (options, message) => {
    expect(() => getThumbnailUrl('play123', options)).toThrow(message)
  })
})

describe('getPublicPlaybackId', () => {
  const base: MuxAsset = { id: 'asset123', status: 'ready', created_at: '0' }

  it('returns the first public playback id, skipping signed ones', () => {
    expect(
      getPublicPlaybackId({
        ...base,
        playback_ids: [
          { id: 'sig1', policy: 'signed' },
          { id: 'pub1', policy: 'public' },
          { id: 'pub2', policy: 'public' },
        ],
      }),
    ).toBe('pub1')
  })

  it('returns undefined when there is no public playback id', () => {
    expect(getPublicPlaybackId(base)).toBeUndefined()
    expect(
      getPublicPlaybackId({ ...base, playback_ids: [{ id: 'd', policy: 'drm' }] }),
    ).toBeUndefined()
  })
})

describe('toStreamStatus', () => {
  it.each([
    ['waiting', 'pending'],
    ['preparing', 'processing'],
    ['asset_created', 'processing'],
    ['ready', 'ready'],
    ['errored', 'error'],
    ['cancelled', 'error'],
    ['timed_out', 'error'],
  ] as const)('maps %s to %s', (status, expected) => {
    expect(toStreamStatus(status)).toBe(expected)
  })
})

describe('resolution mapping', () => {
  it.each([
    [[profile(1280, 720)], '1080p'],
    [[profile(1920, 1080)], '1080p'],
    [[profile(1080, 1920)], '1080p'],
    [[profile(1280, 720), profile(2560, 1440)], '1440p'],
    [[profile(2560, 1441)], '2160p'],
    [[profile(7680, 4320)], '2160p'],
  ])('picks the covering tier for %j → %s', (profiles, tier) => {
    expect(resolutionTierForProfiles(profiles)).toBe(tier)
  })

  it.each([
    [profile(100, 50), '270p'],
    [profile(480, 270), '270p'],
    [profile(640, 360), '360p'],
    [profile(1067, 600), '540p'],
    [profile(1280, 720), '720p'],
    [profile(720, 1280), '720p'],
    [profile(1920, 1080), '1080p'],
    [profile(3840, 2160), '2160p'],
    [profile(7680, 4320), '2160p'],
  ])('caps %j at %s', (input, cap) => {
    expect(maxResolutionForProfile(input)).toBe(cap)
  })
})
