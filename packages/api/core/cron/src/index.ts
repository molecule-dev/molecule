/**
 * Provider-agnostic cron scheduling interface for molecule.dev.
 *
 * Defines the `CronProvider` interface for scheduling, pausing, resuming,
 * cancelling, and manually triggering cron jobs. Bond packages (node-cron,
 * BullMQ, etc.) implement this interface. Application code uses the convenience
 * functions (`schedule`, `cancel`, `list`, `pause`, `resume`, `runNow`, `close`)
 * which delegate to the bonded provider.
 *
 * @example
 * ```typescript
 * import { setProvider, schedule, list, close } from '@molecule/api-cron'
 * import { provider as nodeCron } from '@molecule/api-cron-node-cron'
 *
 * setProvider(nodeCron)
 *
 * const jobId = await schedule('cleanup', '0 3 * * *', async () => {
 *   console.log('Running nightly cleanup...')
 * })
 *
 * const jobs = await list()
 *
 * // On graceful shutdown / test teardown:
 * await close()
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Register once after bonding (never at import time):** call `schedule()` inside an
 *   explicit startup function invoked once after `setProvider()` (or `bond('cron', provider)`).
 *   Never call `schedule()` as a module top-level side effect: `getProvider()` throws when
 *   unbonded, and repeated imports double-register jobs.
 * - **Explicitly close scheduled work:** call `await close()` on graceful shutdown and test
 *   teardown to release timers and queue/worker connections. `close()` safely no-ops when
 *   the bonded provider omits `close`.
 * - **Overlap and handler safety:** `CronOptions.noOverlap` (default `false`) skips ticks
 *   arriving while a prior run is still active (cross-process locking is provider-specific).
 *   Catch and log expected errors inside job callbacks so failures stay visible.
 *
 * @e2e
 * Integration checklist (drive the real flow with no mocks, adapt each item to this app's
 * actual scheduled jobs, and check every box off one by one; a box you cannot check is an
 * integration bug to fix, not a skip):
 * - [ ] Every job the app defines is registered at startup after bonding: `list()` returns
 *   each job without error.
 * - [ ] Each job's real side effect executes when triggered via `runNow(jobId)` (or direct
 *   invocation in short-lived test runs) instead of stubbing the body.
 * - [ ] Re-running a job is safe: invoking twice produces no duplicate charge, send, or row.
 * - [ ] A failing job is observable (error logged/surfaced and job `status` updated), not
 *   silently swallowed.
 * - [ ] Each job's `cron` expression matches the intended cadence, and any manual trigger
 *   or schedule-management endpoint enforces authorization.
 *
 * @module
 */

// Type exports
export * from './browser-guard.js'
export * from './types.js'

// Provider exports
export * from './provider.js'
