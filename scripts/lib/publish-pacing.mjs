/**
 * Publish pacing policy, shared by the paced publisher and the release's own
 * progress estimate.
 *
 * npm rate-limits fleet publishes, so `publish-paced.mjs` sleeps a configured
 * number of seconds after every package it publishes. The release spends that
 * wall clock inside its `publish` stage while it watches the Release workflow,
 * so its "how long should this take" hint has to know the same pacing —
 * otherwise 217 packages at 20 s pacing (72 minutes of deliberate waiting on
 * its own) reads as over-running a 12-minute estimate.
 *
 * One source for the default, consumed by both sides: the publisher takes its
 * `--delay`/`MOL_PUBLISH_DELAY` fallback from here, and the release estimator
 * reads the same environment value through the same function. Side-effect free
 * on purpose — importing this must never publish, claim or spawn anything.
 *
 * @module
 */

/**
 * Seconds between publishes once past the initial burst window when neither `--delay` nor
 * `MOL_PUBLISH_DELAY` says otherwise. Fixed-interval pacing (counting from publish start rather
 * than sleeping on top of upload + confirmation latency) keeps the publish rate well below npm's
 * account-wide limiter while cutting multi-hour dead time on large waves.
 */
export const DEFAULT_PUBLISH_DELAY_S = 10

/**
 * Number of leading packages published at {@link DEFAULT_PUBLISH_BURST_DELAY_S} fixed intervals
 * before settling into {@link DEFAULT_PUBLISH_DELAY_S}. Everyday <40-package releases finish in
 * under two minutes while staying more than 10× below npm's historical unpaced E429 cliff (~500).
 */
export const DEFAULT_PUBLISH_BURST_COUNT = 40

/** Fixed-interval seconds per package inside the leading burst window. */
export const DEFAULT_PUBLISH_BURST_DELAY_S = 2

/**
 * The pace an environment value configures, using the publisher's existing
 * fallback rule: `Number(value) || default`. A blank input (the Release
 * workflow's default), `"0"` and a non-number therefore all mean the default.
 *
 * @param value - Raw `MOL_PUBLISH_DELAY` text, or undefined.
 * @returns Seconds between publishes.
 */
export function envPublishDelaySeconds(value) {
  return Number(value) || DEFAULT_PUBLISH_DELAY_S
}

/**
 * Leading burst package count from `MOL_PUBLISH_BURST_COUNT`. Explicit `"0"` disables burst
 * pacing; blank/missing uses {@link DEFAULT_PUBLISH_BURST_COUNT}.
 *
 * @param value - Raw `MOL_PUBLISH_BURST_COUNT` text, or undefined.
 * @returns Non-negative integer burst count.
 */
export function envPublishBurstCount(value) {
  if (value === undefined || value === null || String(value).trim() === '')
    return DEFAULT_PUBLISH_BURST_COUNT
  const n = Number(value)
  if (n === 0) return 0
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_PUBLISH_BURST_COUNT
}

/**
 * Leading burst interval in seconds from `MOL_PUBLISH_BURST_DELAY`.
 *
 * @param value - Raw `MOL_PUBLISH_BURST_DELAY` text, or undefined.
 * @returns Positive seconds per package inside the burst window.
 */
export function envPublishBurstDelaySeconds(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PUBLISH_BURST_DELAY_S
}

/**
 * Target fixed interval in milliseconds for the `attempted`-th publish (1-based).
 * Never exceeds `delaySeconds`, so an explicit low `--delay` still wins inside the burst window.
 *
 * @param options - Attempt index and pacing settings.
 * @param options.attempted - 1-based count of publishes attempted in this run.
 * @param options.delaySeconds - Sustained interval in seconds.
 * @param [options.burstCount] - Leading burst package count.
 * @param [options.burstDelaySeconds] - Burst interval in seconds.
 * @returns Interval in milliseconds.
 */
export function publishIntervalMs({
  attempted,
  delaySeconds,
  burstCount = DEFAULT_PUBLISH_BURST_COUNT,
  burstDelaySeconds = DEFAULT_PUBLISH_BURST_DELAY_S,
}) {
  const sustained = Number.isFinite(delaySeconds) && delaySeconds > 0 ? delaySeconds : 0
  if (sustained === 0) return 0
  const burst =
    attempted <= burstCount && Number.isFinite(burstDelaySeconds) && burstDelaySeconds > 0
      ? Math.min(sustained, burstDelaySeconds)
      : sustained
  return Math.round(burst * 1000)
}

/**
 * Remaining sleep duration in milliseconds for fixed-interval pacing from publish start.
 * Upload, OIDC token exchange, and registry confirmation time count toward the interval instead
 * of stacking on top of it.
 *
 * @param startedAtMs - Monotonic timestamp when this publish attempt began.
 * @param intervalMs - Target fixed interval in milliseconds.
 * @param nowMs - Current monotonic timestamp.
 * @returns Milliseconds left to sleep (0 when the publish already lasted >= `intervalMs`).
 */
export function remainingIntervalMs(startedAtMs, intervalMs, nowMs) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return 0
  const elapsed = Math.max(0, nowMs - startedAtMs)
  return Math.max(0, Math.round(intervalMs - elapsed))
}

/**
 * Wall-clock minutes the publish stage needs for `pending` packages at
 * `delaySeconds` fixed-interval pacing (with the leading burst window),
 * never below the stage's normal estimate.
 *
 * @param options - Estimate inputs.
 * @param options.pending - Packages this run will publish.
 * @param options.delaySeconds - Configured sustained pause between publishes.
 * @param options.baseMinutes - The stage's normal estimate in minutes.
 * @param [options.burstCount] - Leading burst package count.
 * @param [options.burstDelaySeconds] - Burst interval in seconds.
 * @returns Estimated minutes for the stage.
 */
export function estimatePublishMinutes({
  pending,
  delaySeconds,
  baseMinutes,
  burstCount = DEFAULT_PUBLISH_BURST_COUNT,
  burstDelaySeconds = DEFAULT_PUBLISH_BURST_DELAY_S,
}) {
  const count = Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0
  const pace = Number.isFinite(delaySeconds) && delaySeconds > 0 ? delaySeconds : 0
  if (count === 0 || pace === 0) return baseMinutes
  const burstN = Math.min(count, Math.max(0, Math.floor(burstCount)))
  const burstPace =
    Number.isFinite(burstDelaySeconds) && burstDelaySeconds > 0
      ? Math.min(pace, burstDelaySeconds)
      : pace
  const totalSeconds = burstN * burstPace + (count - burstN) * pace
  return Math.max(baseMinutes, Math.ceil(totalSeconds / 60))
}
