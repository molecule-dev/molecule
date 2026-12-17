/**
 * Mux endpoint defaults and limits.
 *
 * @module
 */

/** Mux Video REST API base URL. Override with `MUX_BASE_URL` (or `MuxClientConfig.baseUrl`). */
export const MUX_DEFAULT_BASE_URL = 'https://api.mux.com/video/v1'

/** Mux playback (HLS delivery) base URL: `${MUX_STREAM_BASE_URL}/{playbackId}.m3u8`. */
export const MUX_STREAM_BASE_URL = 'https://stream.mux.com'

/** Mux image (thumbnail) base URL: `${MUX_IMAGE_BASE_URL}/{playbackId}/thumbnail.jpg`. */
export const MUX_IMAGE_BASE_URL = 'https://image.mux.com'

/** Default webhook timestamp tolerance in seconds (the Mux SDKs' default: 5 minutes). */
export const MUX_WEBHOOK_TOLERANCE_SECONDS = 300

/** Rendition heights Mux's `min_resolution` / `max_resolution` playback modifiers accept. */
export const MUX_RENDITION_HEIGHTS = [270, 360, 480, 540, 720, 1080, 1440, 2160] as const
