/**
 * OpenTelemetry (OTLP/HTTP) monitoring provider for molecule.dev.
 *
 * Runs registered health checks in process, exactly like the default
 * provider, and exports every `runAll()` to an OpenTelemetry Collector (or
 * any OTLP/HTTP endpoint) as JSON: status and latency gauges to
 * `POST /v1/metrics` and one trace with a span per check to `POST /v1/traces`.
 * Set `OTEL_SERVICE_NAME` (required); `OTEL_EXPORTER_OTLP_ENDPOINT` is the
 * BASE URL without `/v1/...` and defaults to `http://localhost:4318`. Call
 * `await provider.shutdown()` when the process stops, or the last few seconds
 * of telemetry are lost.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/
 *
 * @example
 * ```typescript
 * import { createDatabaseCheck, runAll, setProvider } from '@molecule/api-monitoring'
 * import { provider } from '@molecule/api-monitoring-opentelemetry'
 *
 * setProvider(provider)
 * provider.register(createDatabaseCheck())
 *
 * // In the /health route. Also buffers this run's metrics and trace.
 * const health = await runAll()
 * console.log(health.status)
 *
 * // On shutdown, send what is still buffered. shutdown() never rejects.
 * process.once('SIGTERM', () => {
 *   void provider.shutdown().then(() => process.exit(0))
 * })
 * ```
 *
 * @remarks
 * - **Zero dependencies — speaks OTLP/HTTP JSON with the runtime's global
 *   `fetch`**, not the OpenTelemetry SDK. It needs the endpoint's HTTP port
 *   (4318 on a Collector). The gRPC port (4317) does not work.
 * - **`OTEL_SERVICE_NAME` is required.** The OpenTelemetry SDK falls back to
 *   `unknown_service`; this bond refuses to export instead, with a tagged
 *   config-missing error naming the key. `service.name` in
 *   `OTEL_RESOURCE_ATTRIBUTES` (or `createProvider({ serviceName })`) also
 *   satisfies it.
 * - **Only the four general variables are read**: `OTEL_SERVICE_NAME`,
 *   `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` and
 *   `OTEL_RESOURCE_ATTRIBUTES` — on EACH export, never at import time, so a
 *   value resolved into `process.env` later (a secrets bond) is honored. The
 *   per-signal variables (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, ...) are not
 *   read; use `createProvider({ endpoint, headers, exportTimeoutMs })` for
 *   anything else.
 * - **`OTEL_EXPORTER_OTLP_HEADERS` is `key=value,key2=value2`, percent-decoded**:
 *   write a space as `%20` (`Authorization=Bearer%20<token>`). A list that is
 *   not `key=value` pairs, an invalid header, or an endpoint that is not a
 *   plain http(s) BASE URL (one ending in `/v1/metrics` or `/v1/traces` is
 *   refused) fails the export with a `TypeError` that names the variable or
 *   option, and the entry's position, and never prints its value.
 * - **Numeric options are checked by `createProvider()`**, which throws a
 *   `RangeError` naming the option for `NaN` (`Number()` of an unset
 *   variable), `Infinity`, a negative or zero count, or a delay above
 *   2147483647 ms. Leave an option out to get its default.
 * - **`runAll()` never rejects and never waits for the endpoint.** A check
 *   that throws or exceeds `checkTimeoutMs` (default 10000) becomes a `'down'`
 *   entry, as in the default provider. Telemetry is buffered and exported in
 *   the background every `flushIntervalMs` (default 5000) or as soon as
 *   `maxBatchSize` (default 512) items are waiting; an export failure is
 *   logged (once at `warn`, repeats at `debug`) and never reaches the caller
 *   of `runAll()`.
 * - **Failed exports follow OTLP's retry rules.** After a network error, a
 *   timeout or a 408/429/502/503/504 answer the data stays buffered and is
 *   retried with exponential backoff (at most 60 s apart, honoring
 *   `Retry-After`). Any other 4xx/5xx drops that batch. The buffer holds
 *   `maxQueueSize` (default 2048) items per signal; the oldest go first.
 * - **`flush()` rejects, `shutdown()` does not.** `await provider.flush()`
 *   throws an `OpenTelemetryApiError` carrying `status` (HTTP), `code` (the
 *   gRPC code from the body, when sent), `body`, `retryable` and
 *   `retryAfterMs`. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing the endpoint's status. After `shutdown()` health checks keep
 *   working but record no more telemetry.
 * - **Metrics** (gauges): `molecule.health.status`, and per check
 *   `molecule.health.check.status` and `molecule.health.check.latency` (ms),
 *   labelled `molecule.health.check.name` and `molecule.health.check.category`.
 *   A status is `0` operational, `1` degraded, `2` down, so alert on `> 0`.
 * - **Traces**: one `health.runAll` span per run with a `health.check <name>`
 *   child span per check; a `'down'` check sets the span status to error with
 *   the check's message.
 * - **An endpoint that takes only one signal** answers the other with a 404
 *   on every flush. Turn that signal off: `createProvider({ metrics: false })`
 *   or `createProvider({ traces: false })`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './otlp.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
