/**
 * Type definitions for the metrics core interface.
 *
 * Every metrics bond implements {@link MetricsProvider} and honours the
 * behaviour documented on each member, so application code reads the same on
 * any backend.
 *
 * @module
 */

/**
 * Label values for one series of a metric, keyed by label name.
 *
 * Keys must be names declared in the metric's `labelNames`; a key the metric
 * did not declare throws. A declared label left out is recorded as the empty
 * string (Prometheus treats an empty label value as "label absent").
 *
 * Keep every value BOUNDED: a route template (`/users/:id`), an HTTP method,
 * a status code, a plan tier. Never put IDs, raw URLs, emails or other user
 * input in a label — each distinct value set becomes a separate series held in
 * memory forever.
 */
export type MetricLabels = Record<string, string>

/**
 * The three metric kinds every provider supports.
 * - `'counter'` — a value that only goes up (requests served, jobs failed).
 * - `'gauge'` — a value that goes up and down (queue depth, open connections).
 * - `'histogram'` — a distribution of observations in buckets (latency, payload size).
 */
export type MetricType = 'counter' | 'gauge' | 'histogram'

/**
 * Definition passed to {@link MetricsProvider.counter}, {@link MetricsProvider.gauge}
 * and {@link MetricsProvider.histogram}.
 */
export interface MetricDefinition {
  /**
   * Metric name: ASCII letters, digits, `_` and `:`, not starting with a digit
   * (`/^[a-zA-Z_:][a-zA-Z0-9_:]*$/`). Use base units and the conventional
   * suffixes: `_total` for counters, `_seconds` / `_bytes` for measurements.
   */
  name: string
  /** One-line human description, emitted as the metric's `# HELP` text. */
  help: string
  /**
   * Names of the labels this metric's series are split by
   * (`/^[a-zA-Z_][a-zA-Z0-9_]*$/`, never starting with `__`; histograms also
   * reserve `le`). Omit for a metric with a single series.
   */
  labelNames?: readonly string[]
  /**
   * Histogram bucket upper bounds (finite numbers; sorted ascending by the
   * provider, `+Inf` is added automatically). Ignored by counters and gauges.
   * Providers default to `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]`
   * (seconds).
   */
  buckets?: readonly number[]
}

/**
 * A monotonically increasing counter.
 */
export interface CounterMetric {
  /**
   * Adds `value` (default `1`) to the series selected by `labels`.
   *
   * Labels come FIRST: `inc()`, `inc({ route: '/users/:id' })`,
   * `inc({ route: '/users/:id' }, 3)`, or `inc(undefined, 3)` for an unlabeled
   * counter.
   *
   * @param labels - Label values selecting the series.
   * @param value - Amount to add; must be a finite number `>= 0`.
   * @throws {Error} If `value` is negative, `NaN` or infinite, or `labels`
   *   names a label the metric did not declare.
   */
  inc(labels?: MetricLabels, value?: number): void

  /**
   * Returns the current value of the series selected by `labels` (`0` when the
   * series has never been incremented).
   *
   * @param labels - Label values selecting the series.
   */
  get(labels?: MetricLabels): number

  /** Removes every series of this counter (values return to `0`). */
  reset(): void
}

/**
 * A value that can go up and down.
 */
export interface GaugeMetric {
  /**
   * Sets the series selected by `labels` to `value`. The value comes FIRST.
   *
   * @param value - New value; must be a finite number.
   * @param labels - Label values selecting the series.
   * @throws {Error} If `value` is `NaN` or infinite, or `labels` names a label
   *   the metric did not declare.
   */
  set(value: number, labels?: MetricLabels): void

  /**
   * Adds `value` (default `1`) to the series selected by `labels`. Labels come FIRST.
   *
   * @param labels - Label values selecting the series.
   * @param value - Amount to add; must be a finite number.
   * @throws {Error} If `value` is `NaN` or infinite, or `labels` names a label
   *   the metric did not declare.
   */
  inc(labels?: MetricLabels, value?: number): void

  /**
   * Subtracts `value` (default `1`) from the series selected by `labels`.
   * Labels come FIRST.
   *
   * @param labels - Label values selecting the series.
   * @param value - Amount to subtract; must be a finite number.
   * @throws {Error} If `value` is `NaN` or infinite, or `labels` names a label
   *   the metric did not declare.
   */
  dec(labels?: MetricLabels, value?: number): void

  /**
   * Returns the current value of the series selected by `labels` (`0` when the
   * series has never been set).
   *
   * @param labels - Label values selecting the series.
   */
  get(labels?: MetricLabels): number

  /** Removes every series of this gauge (values return to `0`). */
  reset(): void
}

/**
 * Point-in-time view of one histogram series.
 */
export interface HistogramSnapshot {
  /** Number of observations recorded. */
  count: number
  /** Sum of all observed values. */
  sum: number
  /**
   * CUMULATIVE observation count per bucket, keyed by the bucket's upper bound
   * as text (`'0.005'`, `'1'`, …) plus `'+Inf'` (always equal to `count`).
   * Read it by key; key ORDER is not meaningful (JavaScript lists integer-like
   * keys such as `'1'` first), so sort numerically when you need bucket order.
   */
  buckets: Record<string, number>
}

/**
 * A distribution of observations counted into buckets.
 */
export interface HistogramMetric {
  /**
   * Records one observation in the series selected by `labels`. The value comes FIRST.
   *
   * @param value - The observed value (e.g. seconds); must be a finite number.
   * @param labels - Label values selecting the series.
   * @throws {Error} If `value` is `NaN` or infinite, or `labels` names a label
   *   the metric did not declare.
   */
  observe(value: number, labels?: MetricLabels): void

  /**
   * Starts a timer. Calling the returned function observes the elapsed time in
   * SECONDS (with `labels` merged with `endLabels`, end labels winning) and
   * returns it.
   *
   * @example
   * ```typescript
   * const end = queryDuration.startTimer({ query: 'listUsers' })
   * try {
   *   await db.query(sql)
   *   end({ outcome: 'ok' })
   * } catch (error) {
   *   end({ outcome: 'error' })
   *   throw error
   * }
   * ```
   * @param labels - Label values known when the timer starts.
   * @returns A function that records the elapsed seconds and returns them.
   */
  startTimer(labels?: MetricLabels): (endLabels?: MetricLabels) => number

  /**
   * Returns the series selected by `labels` (all zeros when it has no
   * observations yet).
   *
   * @param labels - Label values selecting the series.
   */
  get(labels?: MetricLabels): HistogramSnapshot

  /** Removes every series of this histogram. */
  reset(): void
}

/**
 * Metrics provider interface. All metrics bonds implement this.
 *
 * Registration is idempotent: calling `counter()` / `gauge()` / `histogram()`
 * again with the same definition returns the SAME metric (safe under module
 * reloads and repeated setup). A second definition under an existing name that
 * differs in kind, help, label names or buckets throws instead of silently
 * splitting the metric.
 */
export interface MetricsProvider {
  /** Provider identifier (e.g. `'prometheus'`). */
  readonly name: string

  /**
   * Registers (or returns the already-registered) counter.
   *
   * @param def - Name, help text and optional label names.
   * @returns The counter.
   * @throws {Error} If the name or a label name is invalid, or the name is
   *   already registered with a different definition.
   */
  counter(def: MetricDefinition): CounterMetric

  /**
   * Registers (or returns the already-registered) gauge.
   *
   * @param def - Name, help text and optional label names.
   * @returns The gauge.
   * @throws {Error} If the name or a label name is invalid, or the name is
   *   already registered with a different definition.
   */
  gauge(def: MetricDefinition): GaugeMetric

  /**
   * Registers (or returns the already-registered) histogram.
   *
   * @param def - Name, help text, optional label names and optional buckets.
   * @returns The histogram.
   * @throws {Error} If the name, a label name or a bucket is invalid, or the
   *   name is already registered with a different definition.
   */
  histogram(def: MetricDefinition): HistogramMetric

  /**
   * Renders every registered metric as exposition text for a scraper. Serve it
   * with {@link MetricsProvider.contentType} as the `Content-Type`.
   *
   * @returns The exposition text.
   */
  render(): string

  /** `Content-Type` header value matching {@link MetricsProvider.render}'s format. */
  readonly contentType: string

  /**
   * Resets every metric's values to zero. Registrations are KEPT, so metric
   * handles created earlier keep working (use between tests).
   */
  reset(): void
}
