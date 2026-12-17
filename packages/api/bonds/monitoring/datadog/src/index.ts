/**
 * Datadog monitoring provider for molecule.dev.
 *
 * Runs registered health checks in process, exactly like the default
 * provider, and sends every `runAll()` to Datadog: status and latency gauges
 * to the metrics intake (`POST /api/v2/series`) and, when a check changes
 * status, an event to the event stream (`POST /api/v1/events`). Set
 * `DD_API_KEY` (required) and `DD_SITE` when the account is not on US1
 * (`datadoghq.com`). Call `await provider.shutdown()` when the process
 * stops, or the last few seconds of telemetry are lost.
 *
 * @see https://docs.datadoghq.com/api/latest/metrics/#submit-metrics
 * @see https://docs.datadoghq.com/api/latest/events/#post-an-event
 *
 * @example
 * ```typescript
 * import { createDatabaseCheck, runAll, setProvider } from '@molecule/api-monitoring'
 * import { createProvider, provider } from '@molecule/api-monitoring-datadog'
 *
 * setProvider(provider)
 * provider.register(createDatabaseCheck())
 *
 * // In the /health route. Also buffers this run's metrics for Datadog.
 * const health = await runAll()
 * console.log(health.status)
 *
 * // Or a custom instance: extra tags, a faster flush, no events.
 * const custom = createProvider({ tags: ['team:payments'], flushIntervalMs: 5000, events: false })
 * custom.register(createDatabaseCheck())
 *
 * // On shutdown, send what is still buffered. shutdown() never rejects.
 * process.once('SIGTERM', () => {
 *   void provider.shutdown().then(() => process.exit(0))
 * })
 * ```
 *
 * @remarks
 * - **Zero dependencies — talks to Datadog's REST API with the runtime's
 *   global `fetch`**, not `datadog-api-client`, `dd-trace` or a local Agent.
 *   Every request carries the `DD-API-KEY` header; no application key is
 *   needed for either endpoint.
 * - **`DD_SITE` must match the account's site, written bare**: `datadoghq.com`
 *   (US1, the default), `us3.datadoghq.com`, `us5.datadoghq.com`,
 *   `datadoghq.eu`, `ap1.datadoghq.com` or `ddog-gov.com`. The bond calls
 *   `https://api.<DD_SITE>`. A key from another site gets a 403, and a value
 *   with `https://` or an `app.` prefix fails the export with a `TypeError`
 *   naming `DD_SITE`. `DD_BASE_URL` replaces the whole base URL (a proxy);
 *   it must not include `/api/v2/series`.
 * - **Configuration is lazy and env-driven**: `DD_API_KEY`, `DD_SITE` and
 *   `DD_BASE_URL` are read on EACH export and `DD_SERVICE`, `DD_ENV` and
 *   `DD_VERSION` on each `runAll()` — never at import time — so values
 *   resolved into `process.env` later (a secrets bond) are honored. With
 *   `DD_API_KEY` unset, health checks still work, data stays buffered, the
 *   background export logs a warning, and `flush()` throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming
 *   `DD_API_KEY`.
 * - **`runAll()` never rejects and never waits for Datadog.** A check that
 *   throws or exceeds `checkTimeoutMs` (default 10000) becomes a `'down'`
 *   entry, as in the default provider. Telemetry is flushed in the
 *   background every `flushIntervalMs` (default 10000) or as soon as
 *   `maxBatchSize` (default 200) series wait. Export failures are logged
 *   once at `warn`, then at `debug` until an export succeeds.
 * - **Retries**: after a network error, a timeout, a missing key, or a 408,
 *   429 or 5xx answer the data stays buffered for the next interval. Any
 *   other 4xx (403 bad key, 400 malformed, 413 too large) drops that batch.
 *   The buffer keeps at most `maxBufferSize` (default 2000, at least
 *   `maxBatchSize`) series and events, oldest dropped first; a smaller
 *   value makes `createProvider()` throw a `RangeError`. Points older than
 *   55 minutes are dropped because Datadog ignores points more than an
 *   hour old.
 * - **`flush()` rejects, `shutdown()` does not.** `await provider.flush()`
 *   throws a `DatadogApiError` carrying `status` (HTTP), `code` (Datadog's
 *   first error message), `body` and `retryable`. It is deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500 instead of echoing Datadog's status. After `shutdown()`
 *   health checks keep working but record no more telemetry. The flush
 *   timer is unref'd and never keeps a finished process alive.
 * - **Metrics** (gauges, prefix `molecule.health`, change it with
 *   `metricPrefix`): `molecule.health.status` (overall),
 *   `molecule.health.check.status` and `molecule.health.check.latency`
 *   (milliseconds), the per-check ones tagged `check_name:<name>` and
 *   `check_category:<category>`. Status values follow Datadog's service
 *   check convention: 0 operational, 1 degraded, 2 down, so a monitor on
 *   `max:molecule.health.check.status{*} by {check_name} >= 2` alerts on any
 *   check that is down. Every metric and event also carries `env:`,
 *   `service:` and `version:` (from `DD_ENV`, `DD_SERVICE`, `DD_VERSION` or
 *   the matching option, each left out when unset) plus `tags`.
 * - **Events** are posted only on a status CHANGE: `error` when a check goes
 *   down, `warning` when it degrades, `success` when it recovers. A check
 *   that is operational on its first run posts nothing.
 * - **Billing**: Datadog bills custom metrics per distinct metric name and
 *   tag combination, so cost grows with the number of checks (and distinct
 *   tag values), not with how often `runAll()` runs.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
