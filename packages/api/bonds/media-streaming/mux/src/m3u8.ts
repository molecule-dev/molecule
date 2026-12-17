/**
 * Pure-TypeScript M3U8 (HLS playlist) utilities.
 *
 * Generates media and master playlists, and parses the playlists Mux serves
 * so `getSegment()` can locate segment bytes — all without dependencies.
 *
 * @module
 */

import type { StreamSegment, TranscodeVariant } from '@molecule/api-media-streaming'

import { assertPlaylistSafe } from './validate.js'

/**
 * Options for generating an M3U8 media playlist.
 */
export interface M3u8PlaylistOptions {
  /** HLS playlist version. Defaults to `3`. */
  version?: number

  /**
   * Target segment duration in seconds. Raised to the longest segment
   * (rounded up) when smaller, as the HLS spec requires.
   */
  targetDuration?: number

  /** Whether this is a VOD (complete) or event (growing) playlist. Defaults to `'vod'`. */
  playlistType?: 'vod' | 'event'

  /** Media sequence number for the first segment. Defaults to `0`. */
  mediaSequence?: number
}

/**
 * One variant stream listed in a master playlist.
 */
export interface M3u8Variant {
  /** Absolute URI of the variant's media playlist. */
  uri: string

  /** Peak bandwidth in bits per second (`BANDWIDTH`). */
  bandwidth: number

  /** Frame size (`RESOLUTION`), when declared. */
  resolution?: { width: number; height: number }
}

/**
 * The segments of a parsed media playlist.
 */
export interface M3u8MediaPlaylist {
  /** Ordered segments with absolute URIs. */
  segments: StreamSegment[]

  /** Absolute URI of the `#EXT-X-MAP` initialization segment, when declared (fMP4). */
  initSegmentUri?: string
}

/**
 * Generates an M3U8 media playlist from a list of stream segments.
 *
 * @param segments - Ordered list of stream segments.
 * @param options - Playlist generation options.
 * @returns The M3U8 playlist content as a string.
 * @throws {Error} When a segment URI contains a line break or quote.
 */
export const generateMediaPlaylist = (
  segments: StreamSegment[],
  options: M3u8PlaylistOptions = {},
): string => {
  const version = options.version ?? 3
  const longest = Math.ceil(Math.max(...segments.map((s) => s.duration), 0))
  const targetDuration = Math.max(options.targetDuration ?? 0, longest)
  const mediaSequence = options.mediaSequence ?? 0
  const playlistType = options.playlistType ?? 'vod'

  const lines: string[] = [
    '#EXTM3U',
    `#EXT-X-VERSION:${version}`,
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`,
    `#EXT-X-PLAYLIST-TYPE:${playlistType.toUpperCase()}`,
  ]

  for (const segment of segments) {
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`)
    lines.push(assertPlaylistSafe(segment.uri, 'segment uri'))
  }

  lines.push('#EXT-X-ENDLIST')
  lines.push('')

  return lines.join('\n')
}

/**
 * Generates an M3U8 master playlist for adaptive bitrate streaming.
 *
 * @param variants - The variant streams.
 * @returns The master M3U8 playlist content as a string.
 * @throws {Error} When a profile name or URI contains a line break or quote.
 */
export const generateMasterPlaylist = (variants: TranscodeVariant[]): string => {
  const lines: string[] = ['#EXTM3U']

  for (const variant of variants) {
    const name = assertPlaylistSafe(variant.profile, 'variant profile name')
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${variant.bitrate},RESOLUTION=${variant.width}x${variant.height},NAME="${name}"`,
    )
    lines.push(assertPlaylistSafe(variant.uri, 'variant uri'))
  }

  lines.push('')

  return lines.join('\n')
}

/**
 * Parses an HLS attribute list (`KEY=value,KEY="quoted, value"`).
 *
 * @param list - The text after a tag's colon.
 * @returns Attribute values keyed by name, with quotes removed.
 */
const parseAttributes = (list: string): Record<string, string> => {
  const attributes: Record<string, string> = {}
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g
  for (const match of list.matchAll(pattern)) {
    const [, key, raw] = match
    if (key === undefined || raw === undefined) continue
    attributes[key] = raw.startsWith('"') ? raw.slice(1, -1) : raw
  }
  return attributes
}

/**
 * Splits playlist text into trimmed, non-empty lines.
 *
 * @param content - The playlist text.
 * @returns The lines.
 */
const playlistLines = (content: string): string[] =>
  content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

/**
 * Parses the variant streams of a master playlist.
 *
 * @param content - The master playlist text.
 * @param baseUrl - The playlist's own URL; relative variant URIs resolve against it.
 * @returns The variants in playlist order.
 */
export const parseMasterPlaylist = (content: string, baseUrl: string): M3u8Variant[] => {
  const lines = playlistLines(content)
  const variants: M3u8Variant[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line === undefined || !line.startsWith('#EXT-X-STREAM-INF:')) continue
    const uri = lines[i + 1]
    if (uri === undefined || uri.startsWith('#')) continue
    const attributes = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length))
    const variant: M3u8Variant = {
      uri: new URL(uri, baseUrl).toString(),
      bandwidth: Number(attributes.BANDWIDTH ?? 0) || 0,
    }
    const resolution = /^(\d+)x(\d+)$/.exec(attributes.RESOLUTION ?? '')
    if (resolution) {
      variant.resolution = { width: Number(resolution[1]), height: Number(resolution[2]) }
    }
    variants.push(variant)
    i += 1
  }
  return variants
}

/**
 * Parses the segments of a media playlist.
 *
 * @param content - The media playlist text.
 * @param baseUrl - The playlist's own URL; relative segment URIs resolve against it.
 * @returns The segments (zero-based `index`, `#EXTINF` duration, absolute `uri`)
 *   and the `#EXT-X-MAP` init segment, if any.
 */
export const parseMediaPlaylist = (content: string, baseUrl: string): M3u8MediaPlaylist => {
  const result: M3u8MediaPlaylist = { segments: [] }
  let pendingDuration: number | undefined
  for (const line of playlistLines(content)) {
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number.parseFloat(line.slice('#EXTINF:'.length)) || 0
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const mapUri = parseAttributes(line.slice('#EXT-X-MAP:'.length)).URI
      if (mapUri) result.initSegmentUri = new URL(mapUri, baseUrl).toString()
    } else if (!line.startsWith('#') && pendingDuration !== undefined) {
      result.segments.push({
        index: result.segments.length,
        duration: pendingDuration,
        uri: new URL(line, baseUrl).toString(),
      })
      pendingDuration = undefined
    }
  }
  return result
}
