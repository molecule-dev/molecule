/**
 * In-process Prometheus metrics provider for molecule.dev.
 *
 * Implements `MetricsProvider` from `@molecule/api-metrics` with an
 * in-memory registry rendered as Prometheus text 0.0.4 (default) or
 * OpenMetrics 1.0, plus Express-compatible HTTP request middleware and a
 * scrape endpoint handler.
 *
 * @see https://prometheus.io/docs/instrumenting/exposition_formats/
 *
 * @remarks
 * - **Zero dependencies, zero network calls.** Metrics live in this process's
 *   memory; Prometheus (or any OpenMetrics scraper) pulls them from the
 *   endpoint you mount with `createMetricsHandler()`. Each process / replica
 *   exposes its own values — the scraper aggregates them.
 * - **Strict validation, errors that name the fix.** Metric names must match
 *   `/^[a-zA-Z_:][a-zA-Z0-9_:]*$/`, label names `/^[a-zA-Z_][a-zA-Z0-9_]*$/`
 *   (never `__…`; histograms and `defaultLabels` also reserve `le`). Recording
 *   with a label the metric did not declare throws. Counters reject negative
 *   increments; every value must be a finite number.
 * - **Untrusted label values cannot inject samples.** Label values escape
 *   `\`, `"` and line feeds (HELP text escapes `\` and line feeds, plus `"` in
 *   OpenMetrics), so a value can never break out of its line.
 * - **Bounded memory.** Each metric keeps at most `maxSeriesPerMetric`
 *   (default 10000) distinct label sets; past that, new label sets are dropped
 *   with one warning naming the metric. The HTTP middleware labels requests by
 *   route TEMPLATE (`/users/:id`), normalises unknown methods to `OTHER` and
 *   out-of-range status codes to `unknown`, so it never creates unbounded
 *   series.
 * - **Idempotent registration.** Re-declaring a metric with the same
 *   definition returns the same metric (safe under `tsx watch` / HMR); a
 *   conflicting definition, or a name whose samples would collide with another
 *   metric's (e.g. counter `latency_count` beside histogram `latency`), throws.
 * - **Histograms** default to buckets `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
 *   0.5, 1, 2.5, 5, 10]` seconds and emit cumulative `_bucket{le="…"}`,
 *   `_bucket{le="+Inf"}`, `_sum` and `_count`.
 * - **`createProvider({ prefix, defaultLabels, format, maxSeriesPerMetric })`**
 *   builds an independent registry; `provider` is a ready-made default one.
 *   `reset()` zeroes values but keeps registrations (use between tests).
 *
 * @example
 * ```typescript
 * import express from 'express'
 * import { counter, setProvider } from '@molecule/api-metrics'
 * import {
 *   createHttpMetricsMiddleware,
 *   createMetricsHandler,
 *   provider,
 * } from '@molecule/api-metrics-prometheus'
 *
 * setProvider(provider)
 *
 * const app = express()
 * app.use(createHttpMetricsMiddleware())
 * app.get('/metrics', createMetricsHandler())
 *
 * const signups = counter({ name: 'signups_total', help: 'Completed signups.', labelNames: ['plan'] })
 * signups.inc({ plan: 'pro' })
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './format.js'
export * from './middleware.js'
export * from './provider.js'
export * from './types.js'
