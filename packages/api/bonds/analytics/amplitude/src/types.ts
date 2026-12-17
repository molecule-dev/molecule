/**
 * Types for the Amplitude analytics provider, its batching queue and its
 * HTTP client.
 *
 * @module
 */

import type { AnalyticsProvider } from '@molecule/api-analytics'

/** The Amplitude endpoint a request goes to: HTTP V2 `upload`, `identify` or `groupidentify`. */
export type AmplitudeOperation = 'upload' | 'identify' | 'groupidentify'

/** Device and location fields shared by HTTP V2 events and Identify API identifications. */
export interface AmplitudeDeviceFields {
  /** Version of the app the user is on. */
  app_version?: string
  /** Platform of the device (e.g. `Web`, `iOS`, `Node.js`). */
  platform?: string
  /** Operating system name. */
  os_name?: string
  /** Operating system version. */
  os_version?: string
  /** Device brand. */
  device_brand?: string
  /** Device manufacturer. */
  device_manufacturer?: string
  /** Device model. */
  device_model?: string
  /** Mobile carrier. */
  carrier?: string
  /** Country. */
  country?: string
  /** Region or state. */
  region?: string
  /** City. */
  city?: string
  /** Designated market area. */
  dma?: string
  /** Language setting of the user. */
  language?: string
}

/** One event in an Amplitude HTTP V2 upload (`POST /2/httpapi`). */
export interface AmplitudeEvent extends AmplitudeDeviceFields {
  /** Event name. Required. */
  event_type: string
  /** Your id for the user. `user_id` or `device_id` is required (each at least 5 characters unless `min_id_length` says less). */
  user_id?: string
  /** Device or anonymous id. `user_id` or `device_id` is required. */
  device_id?: string
  /** When the event happened, in milliseconds since the epoch. Defaults to upload time on Amplitude's side. */
  time?: number
  /** Deduplication id: Amplitude ignores a later event with the same `insert_id` (per project) for 7 days. */
  insert_id?: string
  /** Session start time in milliseconds since the epoch, or -1 for no session. */
  session_id?: number
  /** Event properties. */
  event_properties?: Record<string, unknown>
  /** User properties to update with this event (supports `$set`, `$setOnce`, `$add`, … operations). */
  user_properties?: Record<string, unknown>
  /** Groups the event belongs to, by group type (e.g. `{ company: 'acme' }`). */
  groups?: Record<string, string | string[]>
  /** Group properties to update with this event. */
  group_properties?: Record<string, unknown>
  /** Price of the item purchased (revenue events). */
  price?: number
  /** Quantity of the item purchased (revenue events). */
  quantity?: number
  /** Revenue amount (revenue events). */
  revenue?: number
  /** Product identifier (revenue events). */
  productId?: string
  /** Revenue type (e.g. `refund`). */
  revenueType?: string
  /** Latitude of the user. */
  location_lat?: number
  /** Longitude of the user. */
  location_lng?: number
  /** IP address of the user, used for location lookup. Use `$remote` to use the request's IP. */
  ip?: string
  /** Identifier of the library that sent the event. */
  library?: string
}

/** Request-level options of an HTTP V2 upload (the body's `options` object). */
export interface AmplitudeUploadRequestBodyOptions {
  /** Shortest `user_id` / `device_id` Amplitude accepts in this request (Amplitude's default is 5). */
  min_id_length?: number
}

/** A successful HTTP V2 upload response. */
export interface AmplitudeUploadResult {
  /** The HTTP status Amplitude answered with (200). */
  code: number
  /** Events Amplitude accepted. */
  events_ingested: number
  /** Size of the received payload in bytes. */
  payload_size_bytes: number
  /** Server time of the upload, in milliseconds since the epoch. */
  server_upload_time: number
}

/** One user update for the Identify API (`POST /identify`). */
export interface AmplitudeIdentification extends AmplitudeDeviceFields {
  /** Your id for the user. `user_id` or `device_id` is required. */
  user_id?: string
  /** Device or anonymous id. `user_id` or `device_id` is required. */
  device_id?: string
  /** User properties: either plain values (treated as `$set`) or operations (`$set`, `$setOnce`, `$add`, `$append`, `$unset`, …). */
  user_properties?: Record<string, unknown>
  /** Groups the user belongs to, by group type (Accounts add-on). */
  groups?: Record<string, string | string[]>
  /** Whether the user is paying (`"true"` / `"false"`). */
  paying?: string
  /** App version the user first used. */
  start_version?: string
}

/** One group update for the Group Identify API (`POST /groupidentify`). */
export interface AmplitudeGroupIdentification {
  /** Group type (e.g. `company`). */
  group_type: string
  /** The group's id within its type (e.g. `acme`). */
  group_value: string
  /** Group properties: plain values (treated as `$set`) or operations (`$set`, `$setOnce`, `$add`, …). */
  group_properties: Record<string, unknown>
}

/**
 * The parsed body of a non-2xx Amplitude response. Every field is optional:
 * which ones appear depends on the endpoint and the error.
 */
export interface AmplitudeErrorBody {
  /** The HTTP status, echoed in the body. */
  code?: number
  /** Amplitude's error text (e.g. `Invalid API key`), with the API key redacted. */
  error?: string
  /** The request-level field that was missing (e.g. `api_key`, `events`). */
  missing_field?: string
  /** Field name → indexes of events whose value for that field was invalid. */
  events_with_invalid_fields?: Record<string, number[]>
  /** Field name → indexes of events missing that required field. */
  events_with_missing_fields?: Record<string, number[]>
  /** Field name → indexes of events whose `user_id` / `device_id` was shorter than the minimum id length. */
  events_with_invalid_id_lengths?: Record<string, number[]>
  /** Indexes of events Amplitude dropped because their device is silenced (sent too many events). */
  silenced_events?: number[]
  /** Indexes of events throttled in a 429 response. */
  throttled_events?: number[]
}

/** Options for one HTTP request to Amplitude. Every field is optional. */
export interface AmplitudeRequestOptions {
  /** Amplitude project API key. Defaults to `$AMPLITUDE_API_KEY`, read on every request. */
  apiKey?: string
  /**
   * API origin. Defaults to `$AMPLITUDE_BASE_URL`, else `https://api2.amplitude.com`. Use
   * `https://api.eu.amplitude.com` for an EU-resident project. A full endpoint URL (ending in
   * `/2/httpapi`, `/identify` or `/groupidentify`) is accepted and trimmed to its origin.
   */
  baseUrl?: string
  /** Per-request timeout in ms (default 10_000). */
  timeoutMs?: number
  /** Aborts the request early. An abort is not reported as a bond failure. */
  signal?: AbortSignal
  /** Injected fetch (tests). Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/** Options for {@link uploadEvents}: request options plus the HTTP V2 `min_id_length`. */
export interface AmplitudeUploadOptions extends AmplitudeRequestOptions {
  /** Shortest `user_id` / `device_id` Amplitude should accept (sent as `options.min_id_length`; Amplitude's default is 5). */
  minIdLength?: number
}

/** The resolved key and origin for a request. */
export interface AmplitudeResolvedConfig {
  /** The project API key. */
  apiKey: string
  /** The API origin, without a trailing slash or endpoint path. */
  baseUrl: string
}

/** Options for `shutdown()`. */
export interface AmplitudeShutdownOptions {
  /**
   * Total budget in ms for the final drain (default 5000). At the deadline every request in
   * flight, retry wait and drain still running stops; whatever was not sent is counted as dropped.
   */
  deadlineMs?: number
}

/** Running counters, for health reporting and tests. */
export interface AmplitudeStats {
  /** Items (events, identifications, group updates) accepted into the queue. */
  queued: number
  /** Items Amplitude accepted. */
  sent: number
  /** Items dropped: queue full, oversized, unserializable, rejected by Amplitude, out of retries, or queued after `shutdown()`. */
  dropped: number
  /** Items waiting in memory right now. */
  pending: number
}

/** Options for the batching queue. Every field is optional. */
export interface AmplitudeQueueOptions extends AmplitudeUploadOptions {
  /** Flush period in ms (default 10_000, Amplitude's own Node SDK default). */
  flushIntervalMs?: number
  /** Most items per request (default 200, at most 2000). A full batch flushes immediately. */
  maxBatchEvents?: number
  /** Most bytes per request body (default 1_000_000, Amplitude's limit). A single larger item is dropped. */
  maxBatchBytes?: number
  /** Most items held in memory across all endpoints (default 10_000). Further items are dropped. */
  maxQueueEvents?: number
  /** Most bytes held in memory (default 32_000_000; never less than `maxBatchBytes`). Further items are dropped. */
  maxQueueBytes?: number
  /**
   * Retries per batch after the first attempt, for network errors, 429 and 5xx (default 4).
   * A 429/503 with `Retry-After` waits that long (at most 60 s) instead of the backoff.
   */
  maxRetries?: number
  /** First retry delay in ms; doubles per attempt (default 500). */
  retryBaseMs?: number
  /** Where throttled warnings go (default `console.warn`). Never routed through a logger bond. */
  warn?: (message: string, detail?: Record<string, unknown>) => void
}

/** A batching queue that sends events, identifications and group updates to Amplitude. */
export interface AmplitudeQueue {
  /** Queue one HTTP V2 event. Synchronous, never throws, never waits on the network. */
  enqueueEvent(event: AmplitudeEvent): void
  /** Queue one Identify API update. Synchronous, never throws, never waits on the network. */
  enqueueIdentification(identification: AmplitudeIdentification): void
  /** Queue one Group Identify API update. Synchronous, never throws, never waits on the network. */
  enqueueGroupIdentification(identification: AmplitudeGroupIdentification): void
  /** Send everything queued now. Resolves when the queue is drained or Amplitude stopped answering. Never rejects. */
  flush(): Promise<void>
  /** Stop the timer and drain what is left within `deadlineMs` (default 5000), one attempt per batch. */
  shutdown(options?: AmplitudeShutdownOptions): Promise<void>
  /** Current counters. */
  stats(): AmplitudeStats
}

/** Options for {@link createProvider}: queue and request options plus how calls map onto Amplitude. */
export interface AmplitudeAnalyticsOptions extends AmplitudeQueueOptions {
  /**
   * Group type `group()` updates (default `$AMPLITUDE_GROUP_TYPE`, else `'company'`). Group
   * properties need Amplitude's Accounts add-on.
   */
  groupType?: string
  /**
   * `device_id` for events that carry neither `userId` nor `anonymousId` (default
   * `'molecule-server'`), because Amplitude refuses an event without either. Such events share
   * this one identity; pass `userId` / `anonymousId` for anything user-driven.
   */
  serverDeviceId?: string
  /** Stamped as `app_version` on every event and identification. */
  appVersion?: string
  /** Stamped as `platform` on every event and identification. */
  platform?: string
}

/** An analytics provider backed by Amplitude, with its queue's lifecycle exposed. */
export interface AmplitudeAnalyticsProvider extends AnalyticsProvider {
  /** Sets traits on a group of the configured group type (Group Identify API). Sends nothing without traits. */
  group(groupId: string, traits?: Record<string, unknown>): Promise<void>
  /** Send everything queued now. */
  flush(): Promise<void>
  /** Stop the flush timer and send what is left within `deadlineMs` (default 5000). Call before the process exits. */
  shutdown(options?: AmplitudeShutdownOptions): Promise<void>
  /** Queue/sent/dropped counters. */
  stats(): AmplitudeStats
}
