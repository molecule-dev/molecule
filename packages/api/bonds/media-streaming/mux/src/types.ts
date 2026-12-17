/**
 * Mux Video provider types: provider configuration, the Mux REST resource
 * shapes this bond reads, and the Mux-specific provider extension.
 *
 * Request parameters are camelCase; resources returned by the Mux API
 * (`MuxAsset`, `MuxUpload`, `MuxWebhookEvent`) keep Mux's snake_case field
 * names so they match Mux's own API reference.
 *
 * @module
 */

import type { StreamingProvider, StreamManifest, StreamStatus } from '@molecule/api-media-streaming'

/**
 * Who may play a Mux playback ID. `public` URLs play for anyone holding them;
 * `signed` URLs need a JWT `token` query parameter that this bond does not mint.
 */
export type MuxPlaybackPolicy = 'public' | 'signed'

/** Mux encoding quality level (`video_quality`). Omit it to use the account default. */
export type MuxVideoQuality = 'basic' | 'plus' | 'premium'

/** Highest resolution tier Mux encodes, stores and streams an asset at. Mux defaults to `1080p`. */
export type MuxMaxResolutionTier = '1080p' | '1440p' | '2160p'

/** Rendition heights accepted by Mux's `min_resolution` / `max_resolution` playback modifiers. */
export type MuxRenditionResolution =
  '270p' | '360p' | '480p' | '540p' | '720p' | '1080p' | '1440p' | '2160p'

/** Processing state of a Mux asset. */
export type MuxAssetStatus = 'preparing' | 'ready' | 'errored'

/** State of a Mux direct upload. */
export type MuxUploadStatus = 'waiting' | 'asset_created' | 'errored' | 'cancelled' | 'timed_out'

/**
 * Connection settings for the Mux REST API. Every field is optional: a field
 * left unset is read from the environment on each request (never at import).
 */
export interface MuxClientConfig {
  /** Mux access token ID. Defaults to `process.env.MUX_TOKEN_ID`. */
  tokenId?: string

  /** Mux access token secret. Defaults to `process.env.MUX_TOKEN_SECRET`. */
  tokenSecret?: string

  /**
   * Mux Video API base URL including `/video/v1`. Defaults to
   * `process.env.MUX_BASE_URL`, then `https://api.mux.com/video/v1`. Must be
   * `https:` (plain `http:` is accepted only for a loopback host, e.g. a local mock).
   */
  baseUrl?: string

  /** Per-request timeout in milliseconds for REST and playback requests. Defaults to `30000`. */
  requestTimeoutMs?: number
}

/**
 * Configuration for {@link MuxStreamingProvider} instances created by `createProvider()`.
 */
export interface MuxConfig extends MuxClientConfig {
  /** Playback delivery base URL. Defaults to `https://stream.mux.com`. */
  streamBaseUrl?: string

  /** Encoding quality for new assets. Defaults to the Mux account default. */
  videoQuality?: MuxVideoQuality

  /**
   * Resolution tier for assets made by `createStream()`. `transcode()` derives
   * the tier from its profiles instead. Defaults to Mux's own default (`1080p`).
   */
  maxResolutionTier?: MuxMaxResolutionTier

  /** Delay between direct-upload status checks in milliseconds. Defaults to `1000`. */
  pollIntervalMs?: number

  /**
   * How long `createStream()` / `transcode()` wait, after the bytes are
   * uploaded, for Mux to create the asset. Defaults to `60000` ms.
   */
  assetWaitTimeoutMs?: number

  /** Timeout in milliseconds for the byte upload to the direct-upload URL. Defaults to `600000`. */
  uploadRequestTimeoutMs?: number

  /**
   * How long `getSegment()` reuses a stream's resolved segment list, in
   * milliseconds. `0` disables the cache. Defaults to `60000`.
   */
  segmentCacheTtlMs?: number
}

/** A playback ID attached to a Mux asset. */
export interface MuxPlaybackId {
  /** The playback ID used in `stream.mux.com` / `image.mux.com` URLs. */
  id: string

  /** Access policy of this playback ID. */
  policy: MuxPlaybackPolicy | 'drm'
}

/** One track of a Mux asset (as returned by the API). */
export interface MuxTrack {
  /** Track identifier. */
  id: string

  /** Track kind. */
  type: 'video' | 'audio' | 'text'

  /** Track duration in seconds, when known. */
  duration?: number

  /** Largest encoded width in pixels (video tracks). */
  max_width?: number

  /** Largest encoded height in pixels (video tracks). */
  max_height?: number
}

/** Errors Mux recorded while processing an asset. */
export interface MuxAssetErrors {
  /** Error category reported by Mux (e.g. `invalid_input`). */
  type: string

  /** Human-readable detail messages. */
  messages: string[]
}

/** A Mux Video asset (`GET /video/v1/assets/{ASSET_ID}` → `data`). */
export interface MuxAsset {
  /** Asset identifier. */
  id: string

  /** Processing state. */
  status: MuxAssetStatus

  /** Creation time as a Unix-seconds string. */
  created_at: string

  /** Duration in seconds; present once Mux has probed the input. */
  duration?: number

  /** Resolution tier ceiling the asset was created with. */
  max_resolution_tier?: string

  /** Resolution tier Mux actually encoded. */
  resolution_tier?: string

  /** Encoding quality level. */
  video_quality?: string

  /** Display aspect ratio, e.g. `16:9`. */
  aspect_ratio?: string

  /** Playback IDs attached to the asset. */
  playback_ids?: MuxPlaybackId[]

  /** Video, audio and text tracks. */
  tracks?: MuxTrack[]

  /** Processing errors, present when `status` is `errored`. */
  errors?: MuxAssetErrors

  /** Arbitrary metadata supplied at creation. */
  passthrough?: string

  /** Direct upload that created this asset, if any. */
  upload_id?: string

  /** Whether this is a watermarked, 10-second, auto-deleted test asset. */
  test?: boolean
}

/** A Mux direct upload (`POST /video/v1/uploads` → `data`). */
export interface MuxUpload {
  /** Upload identifier. */
  id: string

  /** Upload state. */
  status: MuxUploadStatus

  /** Signed URL that accepts the file bytes via `PUT`. */
  url: string

  /** Seconds the signed URL stays valid. */
  timeout?: number

  /** Asset created from this upload, once `status` is `asset_created`. */
  asset_id?: string

  /** Upload failure detail, when `status` is `errored`. */
  error?: { type?: string; message?: string }

  /** Browser origin the signed URL allows, when one was set. */
  cors_origin?: string

  /** Whether the resulting asset is a test asset. */
  test?: boolean
}

/** Settings applied to an asset Mux creates (shared by URL ingest and direct uploads). */
export interface MuxAssetSettings {
  /** Playback ID policy to create. Defaults to `'public'`. */
  playbackPolicy?: MuxPlaybackPolicy

  /** Encoding quality. Defaults to the Mux account default. */
  videoQuality?: MuxVideoQuality

  /** Resolution tier ceiling. Defaults to Mux's default (`1080p`). */
  maxResolutionTier?: MuxMaxResolutionTier

  /** Arbitrary metadata echoed back on the asset and its webhooks (max 255 characters). */
  passthrough?: string

  /** Create a watermarked, 10-second test asset that Mux deletes after 24 hours. */
  test?: boolean
}

/** Parameters for `createAsset()`. */
export interface MuxCreateAssetParams extends MuxAssetSettings {
  /** Public `http(s)` URL Mux downloads the source media from. */
  url: string
}

/** Parameters for `createDirectUpload()`. */
export interface MuxCreateUploadParams extends MuxAssetSettings {
  /** Browser origin allowed to `PUT` to the signed URL. Required only for in-browser uploads. */
  corsOrigin?: string

  /** Seconds the signed upload URL stays valid (60–604800). Mux defaults to `3600`. */
  timeout?: number
}

/** Options for `getPlaybackUrl()`. */
export interface MuxPlaybackUrlOptions {
  /** Highest rendition the manifest may list (`max_resolution`). */
  maxResolution?: MuxRenditionResolution

  /** Lowest rendition the manifest may list (`min_resolution`). */
  minResolution?: MuxRenditionResolution

  /** List renditions highest-first (`rendition_order=desc`). */
  renditionOrderDesc?: boolean

  /** Playback base URL. Defaults to `https://stream.mux.com`. */
  streamBaseUrl?: string
}

/** Options for `getThumbnailUrl()`. */
export interface MuxThumbnailOptions {
  /** Video timestamp in seconds to capture. Mux defaults to the middle of the video. */
  time?: number

  /** Output width in pixels. */
  width?: number

  /** Output height in pixels. */
  height?: number

  /** Image format. Defaults to `'jpg'`. */
  format?: 'jpg' | 'png' | 'webp'
}

/** Options for `verifyWebhookEvent()`. */
export interface MuxWebhookVerifyOptions {
  /** Webhook signing secret. Defaults to `process.env.MUX_WEBHOOK_SECRET`. */
  secret?: string

  /** Largest accepted clock difference in seconds. Defaults to `300` (Mux SDK default). */
  toleranceSeconds?: number

  /** Current Unix time in seconds, for tests. Defaults to `Date.now() / 1000`. */
  now?: number
}

/** A verified Mux webhook event (`video.asset.ready`, `video.upload.asset_created`, …). */
export interface MuxWebhookEvent {
  /** Event type, e.g. `video.asset.ready`. */
  type: string

  /** Event identifier, when present. */
  id?: string

  /** ISO-8601 creation time of the event, when present. */
  created_at?: string

  /** The object the event is about (`{ type: 'asset', id }`), when present. */
  object?: { type: string; id: string }

  /** The resource snapshot at event time (an asset, upload, …). */
  data: Record<string, unknown>
}

/**
 * A stream manifest enriched with Mux processing state.
 *
 * `id` is the Mux asset ID (persist it with your media record);
 * `manifestUri` is the public `https://stream.mux.com/{playbackId}.m3u8` URL.
 */
export interface MuxStreamManifest extends StreamManifest {
  /** Normalized processing state (`processing` until Mux marks the asset ready). */
  status: StreamStatus

  /** Public playback ID used in `manifestUri`. */
  playbackId: string
}

/**
 * The Mux streaming provider: the core `StreamingProvider` plus status lookup
 * and deletion, which hosted processing needs.
 */
export interface MuxStreamingProvider extends StreamingProvider {
  /**
   * Uploads or ingests media into a new Mux asset.
   *
   * @param input - Media bytes, a local absolute file path, or a public `http(s)` URL.
   * @param options - Core stream options (`protocol` must be `'hls'` when set).
   * @returns The new stream; `status` is `processing` until Mux finishes encoding.
   */
  createStream(
    input: Buffer | string,
    options?: Parameters<StreamingProvider['createStream']>[1],
  ): Promise<MuxStreamManifest>

  /**
   * Reads a stream's current state; once ready, `segments` lists the
   * highest-bandwidth rendition's segments.
   *
   * @param streamId - The Mux asset ID returned as `StreamManifest.id`.
   * @returns The stream with its normalized status.
   */
  getStream(streamId: string): Promise<MuxStreamManifest>

  /**
   * Deletes the Mux asset behind a stream (its playback URLs stop working).
   *
   * @param streamId - The Mux asset ID returned as `StreamManifest.id`.
   */
  deleteStream(streamId: string): Promise<void>
}
