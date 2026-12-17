/**
 * Mux playback helpers: HLS and thumbnail URLs, status normalization and the
 * mapping from core transcode profiles to Mux resolution settings.
 *
 * All functions here are pure — no network calls, no credentials.
 *
 * @module
 */

import type { StreamStatus, TranscodeProfile } from '@molecule/api-media-streaming'

import { MUX_IMAGE_BASE_URL, MUX_RENDITION_HEIGHTS, MUX_STREAM_BASE_URL } from './constants.js'
import { assertSecureBaseUrl } from './http.js'
import type {
  MuxAsset,
  MuxAssetStatus,
  MuxMaxResolutionTier,
  MuxPlaybackUrlOptions,
  MuxRenditionResolution,
  MuxThumbnailOptions,
  MuxUploadStatus,
} from './types.js'
import { assertMuxId } from './validate.js'

/**
 * Whether `value` is a resolution Mux's playback modifiers accept.
 *
 * @param value - The caller-supplied value.
 * @returns `true` for `270p` … `2160p`.
 */
const isRenditionResolution = (value: unknown): value is MuxRenditionResolution =>
  typeof value === 'string' && MUX_RENDITION_HEIGHTS.some((height) => `${height}p` === value)

/**
 * Builds the public HLS playback URL of a Mux playback ID:
 * `https://stream.mux.com/{playbackId}.m3u8`, plus optional
 * `max_resolution` / `min_resolution` / `rendition_order` modifiers.
 *
 * Works for `public` playback IDs only — a `signed` ID also needs a JWT
 * `token`, which this bond does not mint.
 *
 * @param playbackId - The public Mux playback ID.
 * @param options - Optional playback modifiers and base URL.
 * @returns The absolute `.m3u8` URL.
 * @throws {Error} When the ID or a resolution modifier is invalid.
 */
export const getPlaybackUrl = (playbackId: string, options: MuxPlaybackUrlOptions = {}): string => {
  const id = assertMuxId(playbackId, 'playback id')
  const base = assertSecureBaseUrl(
    options.streamBaseUrl ?? MUX_STREAM_BASE_URL,
    'Mux streamBaseUrl',
  )
  const url = new URL(`${base}/${id}.m3u8`)
  for (const [key, value] of [
    ['max_resolution', options.maxResolution],
    ['min_resolution', options.minResolution],
  ] as const) {
    if (value === undefined) continue
    if (!isRenditionResolution(value)) {
      throw new Error(
        `Invalid ${key}: expected one of ${MUX_RENDITION_HEIGHTS.map((h) => `${h}p`).join(', ')} (got ${JSON.stringify(value)})`,
      )
    }
    url.searchParams.set(key, value)
  }
  if (options.renditionOrderDesc) url.searchParams.set('rendition_order', 'desc')
  return url.toString()
}

/**
 * Builds a Mux thumbnail (poster) URL:
 * `https://image.mux.com/{playbackId}/thumbnail.jpg?time=…&width=…&height=…`.
 *
 * @param playbackId - The public Mux playback ID.
 * @param options - Capture time, output size and image format.
 * @returns The absolute image URL.
 * @throws {Error} When the ID is invalid, `time` is negative, or a size is not a positive integer.
 */
export const getThumbnailUrl = (playbackId: string, options: MuxThumbnailOptions = {}): string => {
  const id = assertMuxId(playbackId, 'playback id')
  const url = new URL(`${MUX_IMAGE_BASE_URL}/${id}/thumbnail.${options.format ?? 'jpg'}`)
  if (options.time !== undefined) {
    if (!Number.isFinite(options.time) || options.time < 0) {
      throw new Error(`Invalid thumbnail time: must be a non-negative number of seconds`)
    }
    url.searchParams.set('time', String(options.time))
  }
  for (const key of ['width', 'height'] as const) {
    const value = options[key]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`Invalid thumbnail ${key}: must be a positive integer`)
    }
    url.searchParams.set(key, String(value))
  }
  return url.toString()
}

/**
 * Returns the first `public` playback ID of an asset.
 *
 * @param asset - A Mux asset.
 * @returns The playback ID, or `undefined` when the asset has none.
 */
export const getPublicPlaybackId = (asset: MuxAsset): string | undefined =>
  asset.playback_ids?.find((playback) => playback.policy === 'public')?.id

/**
 * Maps a Mux asset or upload status to the core `StreamStatus`.
 *
 * `waiting` → `pending`; `preparing` / `asset_created` → `processing`;
 * `ready` → `ready`; `errored` / `cancelled` / `timed_out` → `error`.
 *
 * @param status - A Mux asset or direct-upload status.
 * @returns The normalized status.
 */
export const toStreamStatus = (status: MuxAssetStatus | MuxUploadStatus): StreamStatus => {
  switch (status) {
    case 'waiting':
      return 'pending'
    case 'preparing':
    case 'asset_created':
      return 'processing'
    case 'ready':
      return 'ready'
    default:
      return 'error'
  }
}

/**
 * The short side of a profile — what Mux's `…p` resolution labels measure,
 * for landscape and portrait video alike.
 *
 * @param profile - A transcode profile.
 * @returns `min(width, height)`.
 */
const shortSide = (profile: TranscodeProfile): number => Math.min(profile.width, profile.height)

/**
 * Picks the smallest Mux resolution tier that covers every profile.
 *
 * @param profiles - The requested transcode profiles.
 * @returns `1080p`, `1440p` or `2160p`.
 */
export const resolutionTierForProfiles = (profiles: TranscodeProfile[]): MuxMaxResolutionTier => {
  const largest = Math.max(...profiles.map(shortSide))
  if (largest <= 1080) return '1080p'
  if (largest <= 1440) return '1440p'
  return '2160p'
}

/**
 * Picks the `max_resolution` playback modifier for one profile: the largest
 * Mux rendition height that does not exceed the profile's short side
 * (`270p` for anything smaller).
 *
 * @param profile - A transcode profile.
 * @returns The rendition resolution label.
 */
export const maxResolutionForProfile = (profile: TranscodeProfile): MuxRenditionResolution => {
  const side = shortSide(profile)
  const fitting = MUX_RENDITION_HEIGHTS.filter((height) => height <= side)
  const height = fitting.length > 0 ? fitting[fitting.length - 1] : MUX_RENDITION_HEIGHTS[0]
  return `${height}p`
}
