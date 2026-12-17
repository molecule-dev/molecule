/**
 * Segment HTTP Tracking API constants: the default endpoint and the size limits
 * Segment enforces on every request.
 *
 * @module
 */

/**
 * Segment's HTTP Tracking API base URL (US workspaces), including the `/v1`
 * path. Override with the `baseUrl` option or `SEGMENT_BASE_URL` — an EU
 * workspace uses `https://events.eu1.segmentapis.com/v1`.
 */
export const SEGMENT_DEFAULT_BASE_URL = 'https://api.segment.io/v1'

/** Largest serialized message Segment accepts (32 KB). Bigger ones are refused before any request. */
export const SEGMENT_MAX_MESSAGE_BYTES = 32 * 1024

/** Largest `/batch` request body Segment accepts (500 KB). Bigger batches are refused before any request. */
export const SEGMENT_MAX_BATCH_BYTES = 500 * 1024

/** Library name sent as `context.library.name` on every message. */
export const SEGMENT_LIBRARY_NAME = '@molecule/api-analytics-segment'
