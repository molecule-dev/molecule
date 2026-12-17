/**
 * Mux Video implementation of `StreamingProvider`.
 *
 * Mux ingests, encodes and hosts the media; this provider creates assets
 * (direct upload for bytes and local files, URL ingest for public URLs),
 * returns their public HLS playback URLs, and can proxy individual segments
 * from Mux's CDN for apps that serve media through their own endpoints.
 *
 * @module
 */

import { readFile } from 'node:fs/promises'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import type {
  StreamOptions,
  StreamSegment,
  TranscodeProfile,
  TranscodeResult,
} from '@molecule/api-media-streaming'

import {
  createAsset,
  createDirectUpload,
  deleteAsset,
  getAsset,
  uploadMedia,
  waitForUploadAsset,
} from './assets.js'
import { MUX_STREAM_BASE_URL } from './constants.js'
import { assertSecureBaseUrl, invalidResponse, sendTracked } from './http.js'
import {
  generateMediaPlaylist,
  type M3u8Variant,
  parseMasterPlaylist,
  parseMediaPlaylist,
} from './m3u8.js'
import {
  getPlaybackUrl,
  getPublicPlaybackId,
  maxResolutionForProfile,
  resolutionTierForProfiles,
  toStreamStatus,
} from './playback.js'
import type {
  MuxAsset,
  MuxAssetSettings,
  MuxConfig,
  MuxStreamingProvider,
  MuxStreamManifest,
} from './types.js'
import {
  assertMuxId,
  assertSegmentIndex,
  assertTranscodeProfiles,
  classifyMediaInput,
} from './validate.js'

/** Most streams whose segment list `getSegment()` keeps cached at once. */
const MAX_CACHED_STREAMS = 500

/** Most redirects followed while fetching playlists or segments. */
const MAX_REDIRECTS = 3

/** Hosts Mux delivers playlists and segments from. */
const MUX_DELIVERY_HOST = /(^|\.)mux\.com$/i

/**
 * Returns an asset's public playback ID or explains how to add one.
 *
 * @param asset - A Mux asset.
 * @returns The public playback ID.
 * @throws {Error} When the asset has no public playback ID.
 */
const requirePublicPlaybackId = (asset: MuxAsset): string => {
  const playbackId = getPublicPlaybackId(asset)
  if (!playbackId) {
    throw new Error(
      `Mux asset ${asset.id} has no public playback ID — this provider plays public playback IDs only. ` +
        `Add one in the Mux dashboard or with POST /video/v1/assets/${asset.id}/playback-ids {"policy":"public"}.`,
    )
  }
  return playbackId
}

/**
 * Creates a Mux streaming provider.
 *
 * Credentials and the API base URL are read from the environment on every
 * call (`MUX_TOKEN_ID`, `MUX_TOKEN_SECRET`, `MUX_BASE_URL`) unless `config`
 * sets them.
 *
 * @param config - Optional provider configuration.
 * @returns A `MuxStreamingProvider` backed by the Mux Video API.
 */
export const createProvider = (config: MuxConfig = {}): MuxStreamingProvider => {
  const pollIntervalMs = config.pollIntervalMs ?? 1_000
  const assetWaitTimeoutMs = config.assetWaitTimeoutMs ?? 60_000
  const uploadRequestTimeoutMs = config.uploadRequestTimeoutMs ?? 600_000
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000
  const segmentCacheTtlMs = config.segmentCacheTtlMs ?? 60_000

  /** Resolved segment lists keyed by asset ID. */
  const segmentCache = new Map<string, { expiresAt: number; segments: StreamSegment[] }>()

  /**
   * Validates a playlist-derived URL before the server fetches it: https (or
   * loopback http), on a mux.com host or the configured stream host.
   *
   * @param url - Absolute URL from a Mux playlist or redirect.
   * @param operation - The bond operation (telemetry label).
   * @returns The URL, unchanged.
   */
  const assertDeliveryUrl = (url: string, operation: string): string => {
    const streamHost = new URL(
      assertSecureBaseUrl(config.streamBaseUrl ?? MUX_STREAM_BASE_URL, 'Mux streamBaseUrl'),
    ).host
    const parsed = new URL(url)
    try {
      assertSecureBaseUrl(url, 'Mux playback URL')
    } catch (_error) {
      // Re-raised as a reported invalid-response error naming the URL.
      throw invalidResponse(operation, `refusing to fetch non-https playback URL ${parsed.origin}`)
    }
    if (!MUX_DELIVERY_HOST.test(parsed.hostname) && parsed.host !== streamHost) {
      throw invalidResponse(
        operation,
        `refusing to fetch playback URL on unexpected host ${parsed.host}`,
      )
    }
    return url
  }

  /**
   * GETs a playlist or segment from Mux delivery, vetting every redirect target.
   *
   * @param operation - The bond operation (telemetry label).
   * @param url - Absolute delivery URL.
   * @returns The response body bytes.
   */
  const fetchDelivery = async (operation: string, url: string): Promise<Buffer> => {
    let current = assertDeliveryUrl(url, operation)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { status, bytes, location } = await sendTracked(
        operation,
        current,
        { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutMs) },
        'Mux playback',
      )
      if (status < 300 || status >= 400) return bytes
      if (!location)
        throw invalidResponse(operation, `redirect ${status} without a Location header`)
      current = assertDeliveryUrl(new URL(location, current).toString(), operation)
    }
    throw invalidResponse(operation, `more than ${MAX_REDIRECTS} redirects`)
  }

  /**
   * Resolves the segments of an asset's highest-bandwidth rendition.
   *
   * @param asset - A ready Mux asset.
   * @param operation - The bond operation (telemetry label).
   * @returns The rendition's segments with absolute Mux URIs.
   */
  const resolveSegments = async (asset: MuxAsset, operation: string): Promise<StreamSegment[]> => {
    const masterUrl = getPlaybackUrl(requirePublicPlaybackId(asset), {
      streamBaseUrl: config.streamBaseUrl,
    })
    const master = (await fetchDelivery(operation, masterUrl)).toString('utf8')
    const best = parseMasterPlaylist(master, masterUrl).reduce<M3u8Variant | undefined>(
      (top, variant) => (top === undefined || variant.bandwidth > top.bandwidth ? variant : top),
      undefined,
    )
    if (!best) throw invalidResponse(operation, 'the master playlist lists no variant streams')
    const media = (await fetchDelivery(operation, best.uri)).toString('utf8')
    const { segments } = parseMediaPlaylist(media, best.uri)
    if (segments.length === 0)
      throw invalidResponse(operation, 'the media playlist lists no segments')
    if (segmentCacheTtlMs > 0) {
      if (!segmentCache.has(asset.id) && segmentCache.size >= MAX_CACHED_STREAMS) {
        const oldest = segmentCache.keys().next().value
        if (oldest !== undefined) segmentCache.delete(oldest)
      }
      segmentCache.set(asset.id, { expiresAt: Date.now() + segmentCacheTtlMs, segments })
    }
    return segments
  }

  /**
   * Creates the Mux asset for a media input.
   *
   * @param input - Bytes, a local absolute path, or a public http(s) URL.
   * @param settings - Asset settings.
   * @returns The new asset.
   */
  const ingest = async (input: Buffer | string, settings: MuxAssetSettings): Promise<MuxAsset> => {
    const source = classifyMediaInput(input)
    if (source.kind === 'url') return createAsset({ ...settings, url: source.url }, config)
    const bytes = source.kind === 'bytes' ? source.bytes : await readFile(source.path)
    if (bytes.length === 0)
      throw new Error(`Invalid media input: ${JSON.stringify(input)} is empty`)
    const upload = await createDirectUpload(settings, config)
    await uploadMedia(upload.url, bytes, uploadRequestTimeoutMs)
    const assetId = await waitForUploadAsset(
      upload.id,
      { pollIntervalMs, timeoutMs: assetWaitTimeoutMs },
      config,
    )
    return getAsset(assetId, config)
  }

  /**
   * Normalizes a Mux asset to a stream manifest.
   *
   * @param asset - A Mux asset with a public playback ID.
   * @param segments - Resolved segments (empty until the asset is ready).
   * @returns The stream manifest.
   */
  const toManifest = (asset: MuxAsset, segments: StreamSegment[] = []): MuxStreamManifest => {
    const playbackId = requirePublicPlaybackId(asset)
    return {
      id: asset.id,
      protocol: 'hls',
      manifestUri: getPlaybackUrl(playbackId, { streamBaseUrl: config.streamBaseUrl }),
      duration: asset.duration ?? 0,
      segments,
      status: toStreamStatus(asset.status),
      playbackId,
    }
  }

  return {
    async createStream(
      input: Buffer | string,
      options?: StreamOptions,
    ): Promise<MuxStreamManifest> {
      if (options?.protocol !== undefined && options.protocol !== 'hls') {
        throw new Error(`Mux delivers HLS only — protocol '${options.protocol}' is not supported`)
      }
      const asset = await ingest(input, {
        videoQuality: config.videoQuality,
        maxResolutionTier: config.maxResolutionTier,
      })
      return toManifest(asset)
    },

    async transcode(
      input: Buffer | string,
      profiles: TranscodeProfile[],
    ): Promise<TranscodeResult> {
      assertTranscodeProfiles(profiles)
      const asset = await ingest(input, {
        videoQuality: config.videoQuality,
        maxResolutionTier: resolutionTierForProfiles(profiles),
      })
      const { manifestUri, playbackId } = toManifest(asset)
      return {
        id: asset.id,
        masterManifestUri: manifestUri,
        variants: profiles.map((profile) => ({
          profile: profile.name,
          uri: getPlaybackUrl(playbackId, {
            maxResolution: maxResolutionForProfile(profile),
            streamBaseUrl: config.streamBaseUrl,
          }),
          width: profile.width,
          height: profile.height,
          bitrate: profile.videoBitrate,
        })),
      }
    },

    generateManifest(segments: StreamSegment[], options?: StreamOptions): string {
      return generateMediaPlaylist(segments, { targetDuration: options?.segmentDuration })
    },

    async getSegment(streamId: string, segmentIndex: number): Promise<Buffer> {
      assertMuxId(streamId, 'stream id')
      assertSegmentIndex(segmentIndex)

      const cached = segmentCache.get(streamId)
      let segments: StreamSegment[]
      if (cached && cached.expiresAt > Date.now()) {
        segments = cached.segments
      } else {
        const asset = await getAsset(streamId, config)
        if (asset.status !== 'ready') {
          throw new Error(
            `Mux stream ${streamId} is not ready (status: ${asset.status}) — wait for the video.asset.ready webhook or poll getStream()`,
          )
        }
        segments = await resolveSegments(asset, 'getSegment')
      }

      const segment = segments[segmentIndex]
      if (!segment) {
        throw new Error(
          `Segment ${segmentIndex} is out of range — Mux stream ${streamId} has ${segments.length} segments`,
        )
      }
      try {
        return await fetchDelivery('getSegment', segment.uri)
      } catch (error) {
        // A cached segment URL may have gone stale; resolve afresh next time.
        segmentCache.delete(streamId)
        throw error
      }
    },

    async getStream(streamId: string): Promise<MuxStreamManifest> {
      const asset = await getAsset(streamId, config)
      const segments = asset.status === 'ready' ? await resolveSegments(asset, 'getStream') : []
      return toManifest(asset, segments)
    },

    async deleteStream(streamId: string): Promise<void> {
      await deleteAsset(streamId, config)
      segmentCache.delete(streamId)
    },
  }
}

/**
 * The provider with default configuration (credentials from the environment).
 */
export const provider: MuxStreamingProvider = createProvider()
