/**
 * Amplitude analytics provider for molecule.dev.
 *
 * Sends `track()` and `page()` calls as events to Amplitude's HTTP V2 API,
 * `identify()` traits to the Identify API and `group()` traits to the Group
 * Identify API, over `fetch` with no SDK. Calls are queued and sent in
 * batches, so they never wait on the network. Every event carries an
 * `insert_id`, so Amplitude counts a retried batch once. A call rejects when
 * `AMPLITUDE_API_KEY` is not set: add `.catch()` at fire-and-forget call
 * sites, and `await provider.shutdown()` before a process exits or queued
 * events are lost.
 *
 * @example
 * ```typescript
 * import { setProvider, track } from '@molecule/api-analytics'
 * import { createProvider } from '@molecule/api-analytics-amplitude'
 *
 * // apiKey / baseUrl default to AMPLITUDE_API_KEY / AMPLITUDE_BASE_URL, read on every call
 * const amplitude = createProvider({ appVersion: process.env.APP_VERSION })
 * setProvider(amplitude)
 *
 * await track({
 *   name: 'order.placed',
 *   userId: 'user_123',
 *   properties: { total: 42, insert_id: 'order-981-placed' },
 * }).catch((error: unknown) => console.warn('analytics failed', error))
 *
 * // Before the process exits, send what is still queued:
 * await amplitude.shutdown()
 * ```
 *
 * @remarks
 * - **No API key → every call rejects** with a `config.notConfigured` (503)
 *   error naming `AMPLITUDE_API_KEY`, at the line that called it. Key and base
 *   URL are read on every call, so env a secrets bond loads after import
 *   applies. An empty event name, `identify()` userId or `group()` groupId, or
 *   an invalid `timestamp`, rejects with a `TypeError` the same way.
 * - **EU projects:** set `AMPLITUDE_BASE_URL=https://api.eu.amplitude.com`
 *   (exported as `AMPLITUDE_EU_BASE_URL`); an EU project's key is refused by
 *   the default US host `https://api2.amplitude.com`. The value is an origin;
 *   a pasted full endpoint URL (`…/2/httpapi`) is trimmed to its origin.
 * - **Identity:** `userId` → `user_id`, `anonymousId` → `device_id`; pass
 *   both once (e.g. at login) and Amplitude merges the anonymous device into
 *   the user. Amplitude refuses an event with neither, so such events get
 *   `device_id: 'molecule-server'` (`serverDeviceId` option) and all share that
 *   one identity; `bond.failure` events from `trackBondFailure` land there.
 * - **Short ids:** Amplitude rejects a `user_id` / `device_id` shorter than 5
 *   characters (e.g. a numeric id `42`). Pass `minIdLength: 1` to accept them
 *   in event uploads; the warning for such a rejection names this option.
 * - **Deduplication:** every event gets a random `insert_id`; Amplitude
 *   ignores a repeat within 7 days. Put a stable string in
 *   `properties.insert_id` (e.g. `order-981-placed`) and a repeated call (a
 *   retried webhook) is counted once; it is sent as the `insert_id`, not as an
 *   event property.
 * - **Mapping:** `track` → event `name` with `properties` as
 *   `event_properties` and `timestamp` as `time`; `page` → event `Page Viewed`
 *   with `name` / `category` / `url` / `path` / `referrer` among its
 *   properties; `identify` → `$set` of `traits` plus `email` / `name`;
 *   `group(groupId, traits)` → `$set` of the traits on group type
 *   `groupType` / `AMPLITUDE_GROUP_TYPE` (default `company`; Amplitude's
 *   Accounts add-on). `group()` without traits sends nothing. `appVersion` /
 *   `platform` options are stamped as `app_version` / `platform`.
 * - **Batching:** a batch per endpoint is sent every `flushIntervalMs`
 *   (10 s), or at once when `maxBatchEvents` (200, at most 2000) are queued;
 *   a request body stays under `maxBatchBytes` (1 MB). Identify updates go
 *   first, so events see the new user properties.
 * - **Failures:** network errors, 429 and 5xx are retried with backoff
 *   (`maxRetries` 4 from `retryBaseMs` 500 ms; a `Retry-After` is honored, up
 *   to 60 s). A 413 splits the batch. A 400 upload that lists its bad events
 *   drops only those and resends the rest; any other 4xx drops the batch.
 *   Each failure emits `bond.failure` through `trackBondFailure` (bond
 *   `analytics-amplitude`; only the status, never Amplitude's error text,
 *   which can echo the key) and a warning at most once a minute through
 *   `console.warn` (or the `warn` option). The queue holds at most
 *   `maxQueueEvents` (10 000) items / `maxQueueBytes` (32 MB); beyond that new
 *   items are dropped and counted in `stats()`.
 * - **Shutdown:** `shutdown({ deadlineMs })` (default 5000 ms) gives each
 *   remaining batch one attempt within that total budget, then stops
 *   everything, counts what was not sent as dropped and warns once. The flush
 *   timer is `unref`'d and never keeps a process alive. Items tracked after
 *   `shutdown()` are dropped and counted.
 * - `provider` is a default instance created on first use; `createProvider()`
 *   makes independent instances, each with its own queue.
 * - One-off requests without the queue: `uploadEvents()`, `identifyUsers()`
 *   and `identifyGroups()` send at once and reject with `AmplitudeApiError`
 *   (`status`, `code` = Amplitude's error text, `body`) on a non-2xx answer.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './queue.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
