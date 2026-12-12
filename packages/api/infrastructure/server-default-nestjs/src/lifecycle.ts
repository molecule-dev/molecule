import type { NestExpressApplication } from '@nestjs/platform-express'
import type express from 'express'

import { logger } from '@molecule/api-logger'
import {
  type DrainHook,
  type DrainHookReport,
  type LifecycleCheck,
  type LifecycleCheckReport,
  type LivenessReport,
  type ProcessLifecycleProvider,
  type ProcessLifecycleState,
  type ReadinessReport,
  setProvider as setLifecycleProvider,
  type ShutdownHook,
  type ShutdownHookReport,
  type ShutdownReport,
  type WarmupReport,
  type WarmupStep,
  type WarmupStepReport,
} from '@molecule/api-process-lifecycle'

import type { NestLifecycleOptions } from './types.js'

const DEFAULT_CHECK_TIMEOUT_MS = 2_000
const DEFAULT_HOOK_TIMEOUT_MS = 10_000
const DEFAULT_WARMUP_TIMEOUT_MS = 45_000
const DEFAULT_DRAIN_TIMEOUT_MS = 25_000

/** Handle returned when process lifecycle is installed on a NestJS server. */
export interface NestLifecycleHandle {
  /** The bonded process lifecycle provider. */
  readonly provider: ProcessLifecycleProvider
  /** Transitions the process from `starting` to `ready` once the listener owns the port. */
  markReady(): void
  /** Installs OS signal handlers once the server starts listening. */
  installSignals(): void
  /** Runs the graceful shutdown sequence programmatically (also invoked by signals). */
  stop(signal?: string): Promise<void>
  /** Removes registered OS signal handlers (called automatically on `app.close()`). */
  uninstall(): void
}

/** Runs a bounded async check and normalizes timeouts/throws into a failed check report. */
async function runCheck(check: LifecycleCheck): Promise<LifecycleCheckReport> {
  const started = Date.now()
  const timeoutMs = check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  const critical = check.critical !== false
  let timer: NodeJS.Timeout | undefined
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => check.check()),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs).unref()
      }),
    ])
    const durationMs = Date.now() - started
    if (outcome === 'timeout') {
      return {
        name: check.name,
        ok: false,
        critical,
        durationMs,
        detail: `Check timed out after ${timeoutMs}ms`,
        timedOut: true,
      }
    }
    if (outcome === false) {
      return { name: check.name, ok: false, critical, durationMs }
    }
    if (typeof outcome === 'object' && outcome !== null) {
      return {
        name: check.name,
        ok: outcome.ok,
        critical,
        durationMs,
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
      }
    }
    return { name: check.name, ok: true, critical, durationMs }
  } catch (error) {
    return {
      name: check.name,
      ok: false,
      critical,
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Runs one bounded hook step (drain, warmup, or shutdown) without throwing. */
async function runBoundedStep(
  name: string,
  fn: () => void | Promise<void>,
  timeoutMs: number,
): Promise<{ name: string; ok: boolean; durationMs: number; error?: string; timedOut?: boolean }> {
  const started = Date.now()
  let timer: NodeJS.Timeout | undefined
  try {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(fn)
        .then(() => 'ok' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs).unref()
      }),
    ])
    const durationMs = Date.now() - started
    if (outcome === 'timeout') {
      return {
        name,
        ok: false,
        durationMs,
        error: `Timed out after ${timeoutMs}ms`,
        timedOut: true,
      }
    }
    return { name, ok: true, durationMs }
  } catch (error) {
    return {
      name,
      ok: false,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Creates a standalone Node process-lifecycle provider for NestJS servers implementing
 * `@molecule/api-process-lifecycle`.
 * @returns A fresh {@link ProcessLifecycleProvider}.
 */
export function createNestLifecycleProvider(): ProcessLifecycleProvider {
  const startedAt = Date.now()
  let currentState: ProcessLifecycleState = 'starting'
  let inFlight = 0
  let drainReason: string | undefined
  let warm = true
  let warmupPromise: Promise<WarmupReport> | null = null
  let shutdownPromise: Promise<ShutdownReport> | null = null

  const readinessChecks: LifecycleCheck[] = []
  const livenessChecks: LifecycleCheck[] = []
  const shutdownHooks: Array<{ hook: ShutdownHook; seq: number }> = []
  const drainHooks: Array<{ hook: DrainHook; seq: number }> = []
  const warmupSteps: WarmupStep[] = []
  const drainWaiters: Array<() => void> = []
  let sequence = 0

  const notifyDrainWaiters = (): void => {
    if (inFlight > 0) return
    const waiters = drainWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  const runWarmup = (): Promise<WarmupReport> => {
    if (warmupPromise) return warmupPromise
    warmupPromise = (async (): Promise<WarmupReport> => {
      const passStart = Date.now()
      const steps: WarmupStepReport[] = []
      for (const step of [...warmupSteps]) {
        steps.push(
          await runBoundedStep(step.name, step.run, step.timeoutMs ?? DEFAULT_WARMUP_TIMEOUT_MS),
        )
      }
      warm = true
      return {
        ok: steps.every((step) => step.ok),
        durationMs: Date.now() - passStart,
        steps,
      }
    })()
    return warmupPromise
  }

  return {
    state: () => currentState,
    markReady: () => {
      if (currentState !== 'starting') return
      currentState = 'ready'
      if (warmupSteps.length > 0 && !warmupPromise) {
        warm = false
        void runWarmup()
      }
    },
    isDraining: () => currentState === 'draining' || currentState === 'stopped',
    startDraining: (reason?: string) => {
      if (currentState === 'draining' || currentState === 'stopped') return
      currentState = 'draining'
      drainReason = reason
    },
    beginRequest: () => {
      inFlight++
      let released = false
      return () => {
        if (released) return
        released = true
        inFlight = Math.max(0, inFlight - 1)
        notifyDrainWaiters()
      }
    },
    inFlightRequests: () => inFlight,
    waitForRequestsToDrain: (timeoutMs: number): Promise<boolean> => {
      if (inFlight === 0) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        let settled = false
        const timer = setTimeout(
          () => {
            if (settled) return
            settled = true
            resolve(false)
          },
          Math.max(0, timeoutMs),
        ).unref()
        drainWaiters.push(() => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(true)
        })
      })
    },
    registerReadinessCheck: (check) => {
      readinessChecks.push(check)
      return () => {
        const idx = readinessChecks.indexOf(check)
        if (idx >= 0) readinessChecks.splice(idx, 1)
      }
    },
    registerLivenessCheck: (check) => {
      livenessChecks.push(check)
      return () => {
        const idx = livenessChecks.indexOf(check)
        if (idx >= 0) livenessChecks.splice(idx, 1)
      }
    },
    registerShutdownHook: (hook) => {
      const entry = { hook, seq: sequence++ }
      shutdownHooks.push(entry)
      return () => {
        const idx = shutdownHooks.indexOf(entry)
        if (idx >= 0) shutdownHooks.splice(idx, 1)
      }
    },
    registerWarmupStep: (step) => {
      warmupSteps.push(step)
      if (!warmupPromise) warm = false
      return () => {
        const idx = warmupSteps.indexOf(step)
        if (idx >= 0) warmupSteps.splice(idx, 1)
      }
    },
    runWarmup,
    isWarm: () => warm,
    registerDrainHook: (hook) => {
      const entry = { hook, seq: sequence++ }
      drainHooks.push(entry)
      return () => {
        const idx = drainHooks.indexOf(entry)
        if (idx >= 0) drainHooks.splice(idx, 1)
      }
    },
    runDrainHooks: async (reason?: string): Promise<DrainHookReport[]> => {
      const ordered = [...drainHooks].sort(
        (a, b) => (a.hook.order ?? 0) - (b.hook.order ?? 0) || a.seq - b.seq,
      )
      const reports: DrainHookReport[] = []
      for (const { hook } of ordered) {
        reports.push(
          await runBoundedStep(
            hook.name,
            () => hook.run(reason ?? drainReason),
            hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
          ),
        )
      }
      return reports
    },
    isReady: async (): Promise<ReadinessReport> => {
      const draining = currentState === 'draining' || currentState === 'stopped'
      if (draining) {
        return {
          ready: false,
          state: currentState,
          draining: true,
          warm,
          inFlightRequests: inFlight,
          checks: [],
        }
      }
      const checks = await Promise.all(readinessChecks.map(runCheck))
      const criticalOk = checks.every((check) => !check.critical || check.ok)
      return {
        ready: currentState === 'ready' && warm && criticalOk,
        state: currentState,
        draining: false,
        warm,
        inFlightRequests: inFlight,
        checks,
      }
    },
    isLive: async (): Promise<LivenessReport> => {
      const checks = await Promise.all(livenessChecks.map(runCheck))
      const criticalOk = checks.every((check) => !check.critical || check.ok)
      return {
        live: currentState !== 'stopped' && criticalOk,
        state: currentState,
        uptimeMs: Date.now() - startedAt,
        checks,
      }
    },
    runShutdownHooks: (reason?: string): Promise<ShutdownReport> => {
      if (shutdownPromise) return shutdownPromise
      const inFlightAtStart = inFlight
      const passStart = Date.now()
      const finalReason = reason ?? drainReason
      shutdownPromise = (async (): Promise<ShutdownReport> => {
        const ordered = [...shutdownHooks].sort(
          (a, b) => (a.hook.order ?? 0) - (b.hook.order ?? 0) || a.seq - b.seq,
        )
        const hooks: ShutdownHookReport[] = []
        for (const { hook } of ordered) {
          hooks.push(
            await runBoundedStep(hook.name, hook.run, hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS),
          )
        }
        currentState = 'stopped'
        return {
          state: currentState,
          ...(finalReason !== undefined ? { reason: finalReason } : {}),
          durationMs: Date.now() - passStart,
          inFlightAtStart,
          hooks,
        }
      })()
      return shutdownPromise
    },
  }
}

/** Reads an optional numeric timeout setting from environment variables. */
function envNumber(key: string): number | undefined {
  const raw = process.env[key]
  if (!raw || !raw.trim()) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * Installs process-lifecycle tracking, `/health/live`, `/health/ready`, and graceful shutdown
 * onto a NestJS Express application instance.
 * @param app - NestJS Express application instance.
 * @param options - Lifecycle configuration options.
 * @param production - Whether the server is running in production mode.
 * @returns Handle exposing `provider`, `markReady()`, `installSignals()`, `stop()`, and `uninstall()`.
 */
export function installNestLifecycle(
  app: NestExpressApplication,
  options: NestLifecycleOptions = {},
  production = process.env.NODE_ENV === 'production',
): NestLifecycleHandle {
  const provider = options.provider ?? createNestLifecycleProvider()
  if (options.wireProvider !== false) {
    setLifecycleProvider(provider)
  }

  const expressApp = app.getHttpAdapter().getInstance() as express.Express

  expressApp.use((req, res, next) => {
    const pathname = (req.originalUrl || req.url).split('?')[0]
    if (provider.isDraining()) {
      res.setHeader('connection', 'close')
    }
    if (pathname === '/health/live' || pathname === '/health/ready') {
      next()
      return
    }
    const release = provider.beginRequest()
    res.once('finish', release)
    res.once('close', release)
    next()
  })

  expressApp.get('/health/live', (_req, res, next) => {
    void provider
      .isLive()
      .then((report) => {
        res.setHeader('cache-control', 'no-store')
        res.status(report.live ? 200 : 503).json({
          status: report.live ? 'live' : 'not_live',
          uptimeMs: report.uptimeMs,
          checks: report.checks,
        })
      })
      .catch((error: unknown) => next(error))
  })

  expressApp.get('/health/ready', (_req, res, next) => {
    void provider
      .isReady()
      .then((report) => {
        const status = report.ready ? 'ready' : report.draining ? 'draining' : 'not_ready'
        res.setHeader('cache-control', 'no-store')
        if (report.draining) res.setHeader('connection', 'close')
        res.status(report.ready ? 200 : 503).json({
          status,
          state: report.state,
          warm: report.warm,
          inFlightRequests: report.inFlightRequests,
          checks: report.checks,
        })
      })
      .catch((error: unknown) => next(error))
  })

  const exit = options.exit ?? ((code: number) => process.exit(code))
  const signals = options.signals ?? ['SIGTERM', 'SIGINT']
  const handlers = new Map<NodeJS.Signals, () => void>()
  let stopping = false

  const stop = async (signal = 'SIGTERM'): Promise<void> => {
    if (stopping) {
      logger.warn(`Second ${signal} during shutdown — exiting immediately.`)
      exit(1)
      return
    }
    stopping = true

    const flipWaitMs =
      options.flipWaitMs ?? envNumber('SHUTDOWN_LB_FLIP_WAIT_MS') ?? (production ? 5_000 : 0)
    const drainTimeoutMs =
      options.drainTimeoutMs ?? envNumber('SHUTDOWN_TIMEOUT_MS') ?? DEFAULT_DRAIN_TIMEOUT_MS

    try {
      provider.startDraining(signal)
      logger.info(
        `Draining NestJS server (${signal}): ${provider.inFlightRequests()} request(s) in flight.`,
      )
      await provider.runDrainHooks(signal)
      if (flipWaitMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, flipWaitMs))
      }
      const server = app.getHttpServer() as {
        closeIdleConnections?: () => void
        closeAllConnections?: () => void
      }
      server.closeIdleConnections?.()
      const closing = app.close().catch((error: unknown) => {
        logger.debug('app.close() during graceful shutdown failed', { error })
      })
      const drained = await provider.waitForRequestsToDrain(Math.max(0, drainTimeoutMs))
      if (!drained) {
        logger.warn(
          `Drain timed out after ${drainTimeoutMs}ms with ${provider.inFlightRequests()} request(s) still open.`,
        )
        server.closeAllConnections?.()
      }
      await closing
      const report = await provider.runShutdownHooks(signal)
      logger.info(
        `NestJS shutdown complete (${signal}) in ${report.durationMs}ms; ${report.hooks.length} hook(s) ran.`,
      )
    } catch (error) {
      logger.error('NestJS graceful shutdown failed; exiting with code 1.', { error })
      exit(1)
      return
    }
    exit(0)
  }

  const uninstall = (): void => {
    for (const [signal, handler] of handlers) {
      process.off(signal, handler)
    }
    handlers.clear()
  }

  const installSignals = (): void => {
    uninstall()
    for (const signal of signals) {
      const handler = (): void => {
        void stop(signal)
      }
      handlers.set(signal, handler)
      process.on(signal, handler)
    }
  }

  return {
    provider,
    markReady: () => provider.markReady(),
    installSignals,
    stop,
    uninstall,
  }
}
