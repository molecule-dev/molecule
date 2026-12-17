/**
 * Mux Video asset and direct-upload operations over the REST API.
 *
 * Every function reads `MUX_TOKEN_ID` / `MUX_TOKEN_SECRET` / `MUX_BASE_URL`
 * at call time unless the optional `config` argument overrides them.
 *
 * @module
 */

import { setTimeout as sleep } from 'node:timers/promises'

import { MuxUploadError } from './errors.js'
import {
  assertSecureBaseUrl,
  invalidResponse,
  isRecord,
  muxApiRequest,
  readData,
  reportFailure,
  sendTracked,
} from './http.js'
import type {
  MuxAsset,
  MuxAssetSettings,
  MuxAssetStatus,
  MuxClientConfig,
  MuxCreateAssetParams,
  MuxCreateUploadParams,
  MuxPlaybackId,
  MuxTrack,
  MuxUpload,
  MuxUploadStatus,
} from './types.js'
import { assertHttpUrl, assertMuxId } from './validate.js'

/** Default timeout for the byte upload to a direct-upload URL. */
export const DEFAULT_UPLOAD_REQUEST_TIMEOUT_MS = 600_000

const ASSET_STATUSES: readonly MuxAssetStatus[] = ['preparing', 'ready', 'errored']
const UPLOAD_STATUSES: readonly MuxUploadStatus[] = [
  'waiting',
  'asset_created',
  'errored',
  'cancelled',
  'timed_out',
]
const FAILED_UPLOAD_STATUSES: readonly MuxUploadStatus[] = ['errored', 'cancelled', 'timed_out']

/**
 * Narrows `value` to one of `allowed`.
 *
 * @param value - The parsed value.
 * @param allowed - The accepted literals.
 * @returns Whether `value` is one of `allowed`.
 */
const isOneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value)

/**
 * Reads an optional string field.
 *
 * @param data - The source object.
 * @param key - The field name.
 * @returns The string, or `undefined`.
 */
const optionalString = (data: Record<string, unknown>, key: string): string | undefined =>
  typeof data[key] === 'string' ? data[key] : undefined

/**
 * Reads an optional finite-number field.
 *
 * @param data - The source object.
 * @param key - The field name.
 * @returns The number, or `undefined`.
 */
const optionalNumber = (data: Record<string, unknown>, key: string): number | undefined =>
  typeof data[key] === 'number' && Number.isFinite(data[key]) ? data[key] : undefined

/**
 * Narrows a Mux `playback_ids` array.
 *
 * @param value - The parsed field.
 * @returns The well-formed playback IDs.
 */
const toPlaybackIds = (value: unknown): MuxPlaybackId[] =>
  Array.isArray(value)
    ? value.flatMap((item): MuxPlaybackId[] =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        isOneOf(item.policy, ['public', 'signed', 'drm'] as const)
          ? [{ id: item.id, policy: item.policy }]
          : [],
      )
    : []

/**
 * Narrows a Mux `tracks` array.
 *
 * @param value - The parsed field.
 * @returns The well-formed tracks.
 */
const toTracks = (value: unknown): MuxTrack[] =>
  Array.isArray(value)
    ? value.flatMap((item): MuxTrack[] => {
        if (!isRecord(item) || typeof item.id !== 'string') return []
        if (!isOneOf(item.type, ['video', 'audio', 'text'] as const)) return []
        const track: MuxTrack = { id: item.id, type: item.type }
        const duration = optionalNumber(item, 'duration')
        const maxWidth = optionalNumber(item, 'max_width')
        const maxHeight = optionalNumber(item, 'max_height')
        if (duration !== undefined) track.duration = duration
        if (maxWidth !== undefined) track.max_width = maxWidth
        if (maxHeight !== undefined) track.max_height = maxHeight
        return [track]
      })
    : []

/**
 * Narrows a Mux asset object, keeping the fields this bond documents.
 *
 * @param data - The `data` object of an asset response.
 * @param operation - The bond operation (telemetry label).
 * @returns The asset.
 * @throws {MuxInvalidResponseError} When `id` or `status` is missing or unknown.
 */
const toMuxAsset = (data: Record<string, unknown>, operation: string): MuxAsset => {
  if (typeof data.id !== 'string' || !isOneOf(data.status, ASSET_STATUSES)) {
    throw invalidResponse(operation, 'the asset has no string `id` or a known `status`')
  }
  const asset: MuxAsset = {
    id: data.id,
    status: data.status,
    created_at: optionalString(data, 'created_at') ?? '',
    playback_ids: toPlaybackIds(data.playback_ids),
    tracks: toTracks(data.tracks),
  }
  const duration = optionalNumber(data, 'duration')
  if (duration !== undefined) asset.duration = duration
  for (const key of [
    'max_resolution_tier',
    'resolution_tier',
    'video_quality',
    'aspect_ratio',
    'passthrough',
    'upload_id',
  ] as const) {
    const value = optionalString(data, key)
    if (value !== undefined) asset[key] = value
  }
  if (typeof data.test === 'boolean') asset.test = data.test
  if (isRecord(data.errors)) {
    asset.errors = {
      type: optionalString(data.errors, 'type') ?? 'unknown',
      messages: Array.isArray(data.errors.messages)
        ? data.errors.messages.filter((m): m is string => typeof m === 'string')
        : [],
    }
  }
  return asset
}

/**
 * Narrows a Mux direct-upload object.
 *
 * @param data - The `data` object of an upload response.
 * @param operation - The bond operation (telemetry label).
 * @returns The upload.
 * @throws {MuxInvalidResponseError} When `id` or `status` is missing or unknown.
 */
const toMuxUpload = (data: Record<string, unknown>, operation: string): MuxUpload => {
  if (typeof data.id !== 'string' || !isOneOf(data.status, UPLOAD_STATUSES)) {
    throw invalidResponse(operation, 'the upload has no string `id` or a known `status`')
  }
  const upload: MuxUpload = {
    id: data.id,
    status: data.status,
    url: optionalString(data, 'url') ?? '',
  }
  const timeout = optionalNumber(data, 'timeout')
  if (timeout !== undefined) upload.timeout = timeout
  const assetId = optionalString(data, 'asset_id')
  if (assetId !== undefined) upload.asset_id = assetId
  const corsOrigin = optionalString(data, 'cors_origin')
  if (corsOrigin !== undefined) upload.cors_origin = corsOrigin
  if (typeof data.test === 'boolean') upload.test = data.test
  if (isRecord(data.error)) {
    upload.error = {
      type: optionalString(data.error, 'type'),
      message: optionalString(data.error, 'message'),
    }
  }
  return upload
}

/**
 * Builds Mux's asset-settings body from camelCase settings.
 *
 * @param settings - The asset settings.
 * @returns The snake_case request fields.
 */
const assetSettingsBody = (settings: MuxAssetSettings): Record<string, unknown> => {
  const body: Record<string, unknown> = {
    playback_policies: [settings.playbackPolicy ?? 'public'],
  }
  if (settings.videoQuality) body.video_quality = settings.videoQuality
  if (settings.maxResolutionTier) body.max_resolution_tier = settings.maxResolutionTier
  if (settings.passthrough !== undefined) body.passthrough = settings.passthrough
  if (settings.test !== undefined) body.test = settings.test
  return body
}

/**
 * Creates a Mux asset that Mux ingests from a public URL
 * (`POST /video/v1/assets`). Mux's servers download the file, so the URL must
 * be reachable from the public internet; the asset starts `preparing`.
 *
 * @param params - Source URL and asset settings (playback policy defaults to `'public'`).
 * @param config - Optional credential / endpoint overrides.
 * @returns The new asset, including its playback IDs.
 */
export const createAsset = async (
  params: MuxCreateAssetParams,
  config: MuxClientConfig = {},
): Promise<MuxAsset> => {
  const url = assertHttpUrl(params.url)
  const parsed = await muxApiRequest(config, 'createAsset', 'POST', '/assets', {
    inputs: [{ url }],
    ...assetSettingsBody(params),
  })
  return toMuxAsset(readData(parsed, 'createAsset'), 'createAsset')
}

/**
 * Retrieves a Mux asset (`GET /video/v1/assets/{ASSET_ID}`).
 *
 * @param assetId - The Mux asset ID.
 * @param config - Optional credential / endpoint overrides.
 * @returns The asset with its current status, duration and playback IDs.
 */
export const getAsset = async (
  assetId: string,
  config: MuxClientConfig = {},
): Promise<MuxAsset> => {
  const id = assertMuxId(assetId, 'asset id')
  const parsed = await muxApiRequest(config, 'getAsset', 'GET', `/assets/${id}`)
  return toMuxAsset(readData(parsed, 'getAsset'), 'getAsset')
}

/**
 * Permanently deletes a Mux asset (`DELETE /video/v1/assets/{ASSET_ID}`).
 * Its playback URLs stop working.
 *
 * @param assetId - The Mux asset ID.
 * @param config - Optional credential / endpoint overrides.
 */
export const deleteAsset = async (assetId: string, config: MuxClientConfig = {}): Promise<void> => {
  const id = assertMuxId(assetId, 'asset id')
  await muxApiRequest(config, 'deleteAsset', 'DELETE', `/assets/${id}`)
}

/**
 * Creates a Mux direct upload (`POST /video/v1/uploads`): a signed URL that
 * accepts the file bytes via `PUT`. Hand `upload.url` to a browser (set
 * `corsOrigin` to your app's origin) or pass it to {@link uploadMedia} from
 * the server. Mux creates the asset once the bytes arrive.
 *
 * @param params - Upload and new-asset settings (playback policy defaults to `'public'`).
 * @param config - Optional credential / endpoint overrides.
 * @returns The upload, with `url` and `status: 'waiting'`.
 */
export const createDirectUpload = async (
  params: MuxCreateUploadParams = {},
  config: MuxClientConfig = {},
): Promise<MuxUpload> => {
  const body: Record<string, unknown> = { new_asset_settings: assetSettingsBody(params) }
  if (params.corsOrigin !== undefined) body.cors_origin = params.corsOrigin
  if (params.timeout !== undefined) body.timeout = params.timeout
  const parsed = await muxApiRequest(config, 'createDirectUpload', 'POST', '/uploads', body)
  const upload = toMuxUpload(readData(parsed, 'createDirectUpload'), 'createDirectUpload')
  if (!upload.url) throw invalidResponse('createDirectUpload', 'the upload has no `url`')
  return upload
}

/**
 * Retrieves a Mux direct upload (`GET /video/v1/uploads/{UPLOAD_ID}`).
 * `asset_id` is set once `status` is `asset_created`.
 *
 * @param uploadId - The Mux direct upload ID.
 * @param config - Optional credential / endpoint overrides.
 * @returns The upload with its current status.
 */
export const getDirectUpload = async (
  uploadId: string,
  config: MuxClientConfig = {},
): Promise<MuxUpload> => {
  const id = assertMuxId(uploadId, 'upload id')
  const parsed = await muxApiRequest(config, 'getDirectUpload', 'GET', `/uploads/${id}`)
  return toMuxUpload(readData(parsed, 'getDirectUpload'), 'getDirectUpload')
}

/**
 * Sends media bytes to a direct-upload URL with `PUT`. No Mux credentials are
 * sent — the signed URL is the authorization.
 *
 * @param uploadUrl - `MuxUpload.url` from {@link createDirectUpload} (must be https).
 * @param bytes - The media file contents.
 * @param timeoutMs - Request timeout in milliseconds. Defaults to `600000`.
 */
export const uploadMedia = async (
  uploadUrl: string,
  bytes: Buffer,
  timeoutMs: number = DEFAULT_UPLOAD_REQUEST_TIMEOUT_MS,
): Promise<void> => {
  // Validate only: the signed URL is sent byte-for-byte (no slash trimming).
  assertSecureBaseUrl(uploadUrl, 'Mux upload URL')
  // View the Buffer's own ArrayBuffer (no copy); copy only a shared-memory Buffer,
  // which fetch cannot send.
  const { buffer } = bytes
  const body =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes)
  await sendTracked(
    'uploadMedia',
    uploadUrl,
    {
      method: 'PUT',
      redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    },
    'Mux upload',
  )
}

/**
 * Polls a direct upload until Mux has created its asset.
 *
 * @param uploadId - The Mux direct upload ID.
 * @param options - `pollIntervalMs` between checks and the overall `timeoutMs`.
 * @param options.pollIntervalMs - Delay between status checks in milliseconds.
 * @param options.timeoutMs - How long to wait before giving up, in milliseconds.
 * @param config - Optional credential / endpoint overrides.
 * @returns The created asset's ID.
 * @throws {MuxUploadError} When the upload fails, is cancelled, times out at
 *   Mux, or no asset appears within `timeoutMs`.
 */
export const waitForUploadAsset = async (
  uploadId: string,
  options: { pollIntervalMs: number; timeoutMs: number },
  config: MuxClientConfig = {},
): Promise<string> => {
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    const upload = await getDirectUpload(uploadId, config)
    if (upload.asset_id) return upload.asset_id
    if (isOneOf(upload.status, FAILED_UPLOAD_STATUSES)) {
      const error = new MuxUploadError(
        upload.id,
        upload.status,
        upload.error?.message ?? 'no detail from Mux',
      )
      reportFailure('waitForUploadAsset', error)
      throw error
    }
    if (Date.now() >= deadline) {
      const error = new MuxUploadError(
        upload.id,
        'wait_timeout',
        `no asset after ${options.timeoutMs} ms (upload status: ${upload.status})`,
      )
      reportFailure('waitForUploadAsset', error)
      throw error
    }
    await sleep(options.pollIntervalMs)
  }
}
