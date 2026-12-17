/**
 * Application metrics interface for molecule.dev.
 *
 * Defines the `MetricsProvider` contract (counters, gauges, histograms and an
 * exposition `render()` for scrapers) plus bond accessors and convenience
 * functions that delegate to the bonded provider.
 *
 * @remarks
 * - **Declare metrics once, at module scope.** `counter()`, `gauge()` and
 *   `histogram()` may run before `setProvider()`: each metric registers on
 *   the provider as soon as one is bonded, so `setProvider()` throws at
 *   startup for an invalid definition (listing every one) and unlabeled
 *   metrics are scraped as `0` before first use. Recording before a provider
 *   is bonded throws a message naming the fix.
 * - **Registration is idempotent.** Declaring the same name again with the
 *   same definition returns the same metric; a conflicting definition (other
 *   kind, help, labels or buckets) throws instead of splitting the metric.
 * - **Labels must stay bounded.** Use route templates (`/users/:id`), methods,
 *   status codes, plan tiers. Never IDs, raw URLs, emails or other user input:
 *   every distinct label set is a separate series kept in memory. A label the
 *   metric did not declare in `labelNames` throws.
 * - **Argument order:** `inc(labels?, value?)` / `dec(labels?, value?)` take
 *   labels first; `set(value, labels?)` / `observe(value, labels?)` take the
 *   value first. Values must be finite numbers; counters only go up.
 * - **Durations are in seconds** (`startTimer()` returns seconds; default
 *   histogram buckets are seconds).
 * - **Serving the scrape endpoint:** respond with `renderMetrics()` and
 *   `requireProvider().contentType`. Keep the endpoint off the public internet
 *   (internal port, network policy or auth): it reveals route names and
 *   traffic volumes.
 *
 * @example
 * ```typescript
 * import { counter, histogram, setProvider } from '@molecule/api-metrics'
 * import { provider } from '@molecule/api-metrics-prometheus'
 *
 * setProvider(provider)
 *
 * const ordersPlaced = counter({
 *   name: 'orders_placed_total',
 *   help: 'Orders placed.',
 *   labelNames: ['payment_method'],
 * })
 * const checkoutSeconds = histogram({
 *   name: 'checkout_duration_seconds',
 *   help: 'Checkout handler duration.',
 * })
 *
 * const end = checkoutSeconds.startTimer()
 * ordersPlaced.inc({ payment_method: 'card' })
 * end()
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
