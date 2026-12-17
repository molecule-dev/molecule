/**
 * Mux Video media streaming provider for molecule.dev.
 *
 * Mux ingests, encodes and hosts your video; this bond implements
 * `StreamingProvider` over the Mux REST API (global `fetch`, no SDK).
 * `createStream()` uploads a `Buffer` or local absolute file (Mux direct
 * upload) or hands a public `http(s)` URL to Mux, and returns a manifest whose
 * `id` is the **Mux asset ID** (persist it) and whose `manifestUri` is the
 * public `https://stream.mux.com/{playbackId}.m3u8` URL. Encoding is
 * asynchronous: the returned `status` is `processing`, `duration` is `0` and
 * `segments` is empty until Mux marks the asset ready, so gate the player on
 * `provider.getStream(id)` returning `status: 'ready'` (or on the
 * `video.asset.ready` webhook, verified with `verifyWebhookEvent()`).
 *
 * @example
 * ```typescript
 * import { createStream, setProvider } from '@molecule/api-media-streaming'
 * import {
 *   getThumbnailUrl,
 *   getWebhookStreamStatus,
 *   MuxWebhookSignatureError,
 *   provider,
 *   verifyWebhookEvent,
 * } from '@molecule/api-media-streaming-mux'
 *
 * setProvider(provider)
 *
 * // A public URL is ingested by Mux; a Buffer or absolute path is uploaded.
 * const stream = await createStream('https://example.com/videos/intro.mp4')
 * console.log(stream.id, stream.manifestUri) // Mux asset ID, 'https://stream.mux.com/….m3u8'
 *
 * // Later (background job or status endpoint): mount the player only when ready.
 * const current = await provider.getStream(stream.id)
 * if (current.status === 'ready') {
 *   console.log(current.manifestUri, getThumbnailUrl(current.playbackId, { time: 2, width: 640 }))
 * }
 *
 * // Webhook route: verify the RAW body against the Mux-Signature header.
 * const rawBody = '{"type":"video.asset.ready","data":{"id":"abc123","status":"ready"}}'
 * const signatureHeader = 't=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000'
 * try {
 *   const update = getWebhookStreamStatus(verifyWebhookEvent(rawBody, signatureHeader))
 *   console.log(update) // { streamId: 'abc123', status: 'ready' } → update your media record
 * } catch (error) {
 *   if (error instanceof MuxWebhookSignatureError) console.log('respond 400:', error.reason)
 * }
 * ```
 *
 * @remarks
 * - **Secrets:** `MUX_TOKEN_ID` + `MUX_TOKEN_SECRET` (HTTP Basic auth) are
 *   read on every call; a missing one throws `config.notConfigured` (503).
 *   Access tokens are scoped to ONE Mux environment — a development token
 *   gets 401/404 for production assets. `MUX_WEBHOOK_SECRET` is per webhook
 *   endpoint and only needed by `verifyWebhookEvent()`. `MUX_BASE_URL`
 *   (default `https://api.mux.com/video/v1`) must be https unless loopback.
 * - **Inputs:** a string is either a public `http(s)` URL (Mux's servers
 *   download it, so a localhost or private-network URL fails at Mux) or a
 *   local absolute path (read from disk and uploaded). `file:`, `mux:`,
 *   relative paths and other schemes are rejected. Never pass raw user input
 *   as a path. Buffer/path inputs are held in memory, PUT to the signed upload
 *   URL (no Mux credentials are sent there), then the call polls until Mux
 *   creates the asset (`assetWaitTimeoutMs`, default 60 s) — run
 *   `createStream()` / `transcode()` from a background job, not inline in an
 *   upload request.
 * - **Browser uploads:** for large files, skip proxying bytes through your
 *   API: `createDirectUpload({ corsOrigin: 'https://your.app' })` returns a
 *   signed `url` the browser PUTs to; store `upload.id`, then resolve the
 *   asset with `waitForUploadAsset()` or the `video.upload.asset_created` webhook.
 * - **HLS only:** `protocol: 'dash'` throws. `segmentDuration` and
 *   `outputPath` are ignored — Mux segments and hosts the output.
 * - **`transcode()`** cannot dictate renditions: Mux builds its own adaptive
 *   ladder. Profiles set `max_resolution_tier` (largest short side ≤1080 →
 *   `1080p`, ≤1440 → `1440p`, else `2160p`) and each variant `uri` is the
 *   playback URL capped with `max_resolution` (largest Mux rendition ≤ the
 *   profile's short side). Variant `width` / `height` / `bitrate` echo the
 *   request, not Mux's measured output.
 * - **Playback is public:** playback IDs are created with the `public`
 *   policy, and anyone holding a `stream.mux.com` URL can play it (the URLs
 *   do not expire). For private media, do not hand out `manifestUri`: serve
 *   your own authorized endpoints that return
 *   `generateManifest(segments mapped to your segment route)` and stream
 *   `getSegment(id, index)`. Signed (JWT) playback is not implemented.
 * - **`getSegment()`** works only once the asset is ready. It looks up the
 *   asset and fetches the master and highest-bandwidth media playlists (cached
 *   per stream for `segmentCacheTtlMs`, default 60 s), then one CDN fetch per
 *   segment. Playlist and segment URLs must be https on a `mux.com` host (or
 *   the configured `streamBaseUrl` host). If the rendition declares an
 *   `#EXT-X-MAP` init segment, players need that too, which the core
 *   interface cannot express — play `manifestUri` directly in that case.
 * - **Webhooks:** pass the RAW request body (before JSON parsing) and the
 *   `Mux-Signature` header to `verifyWebhookEvent()`; respond 400 on
 *   `MuxWebhookSignatureError`. To play the webhook sender locally, sign a
 *   payload with `computeWebhookSignature(t, body, secret)` and send
 *   `Mux-Signature: t=<t>,v1=<signature>` with a current `t`.
 * - **Errors:** Mux failures throw `MuxApiError` (`status`, `code`, `body`),
 *   `MuxUploadError` or `MuxInvalidResponseError`, and are reported via
 *   `trackBondFailure`. None carries `statusCode`, so API middleware answers
 *   500 rather than echoing Mux's status.
 * - **Outbound hosts:** `api.mux.com`, `stream.mux.com` and other `*.mux.com`
 *   delivery hosts, plus the direct-upload host (`storage.googleapis.com`).
 *
 * @module
 */

export * from './assets.js'
export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './m3u8.js'
export * from './playback.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './validate.js'
export * from './webhook.js'
