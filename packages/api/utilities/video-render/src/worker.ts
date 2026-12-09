/**
 * Worker entry point: consume {@link RenderJobMessage}s from the queue and
 * shell out to ffmpeg.
 *
 * The worker is a pure function of `(message, deps)` — `deps` are the job
 * store + ffmpeg runner, both injectable. This keeps the worker testable
 * end-to-end without mocking module-level state.
 *
 * Lifecycle:
 *  1. Read job status — bail out if `cancelled`.
 *  2. Set status to `rendering` with `startedAt`.
 *  3. Build argv via {@link buildFfmpegArgs}.
 *  4. Spawn ffmpeg via the bonded {@link FfmpegRunner}.
 *  5. Stream stderr → progress fraction (`time= / timeline.duration`).
 *  6. On exit: code 0 → `completed`, non-zero → `failed`.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { assertSafePath, buildFfmpegArgs } from './buildFfmpegArgs.js'
import {
  type FfmpegProcess,
  type FfmpegRunner,
  getFfmpegRunner as getDefaultFfmpegRunner,
  parseFfmpegProgressSeconds,
} from './ffmpeg.js'
import { isTerminal, withJobStatus } from './jobStatus.js'
import { getJobStore as getDefaultJobStore, type JobStore } from './jobStore.js'
import type { RenderJobMessage, RenderJobStatus } from './types.js'

const runningByStore = new WeakMap<JobStore, Set<string>>()
const RENDER_TIMEOUT_MS = 600_000

/**
 * Optional dependency overrides for {@link processRenderJob}. Defaults to
 * the bonded job store + ffmpeg runner.
 */
export interface ProcessRenderJobDeps {
  /** Override the job store. Defaults to {@link getDefaultJobStore}. */
  jobStore?: JobStore
  /** Override the ffmpeg runner. Defaults to {@link getDefaultFfmpegRunner}. */
  ffmpegRunner?: FfmpegRunner
}

/**
 * Process a single render job. Returns the terminal {@link RenderJobStatus}
 * after the worker observes ffmpeg's exit (or the job's cancellation).
 *
 * Implementations of `@molecule/api-queue` consumers wire this up by
 * subscribing to the queue and calling `processRenderJob(message)` for each
 * received message.
 *
 * @param message - The render job message to process.
 * @param deps - Optional dependency overrides (primarily for tests).
 * @returns The final job status.
 */
export async function processRenderJob(
  message: RenderJobMessage,
  deps: ProcessRenderJobDeps = {},
): Promise<RenderJobStatus> {
  const jobStore = deps.jobStore ?? getDefaultJobStore()
  const ffmpegRunner = deps.ffmpegRunner ?? getDefaultFfmpegRunner()

  const jobId = message.jobId
  let running = runningByStore.get(jobStore)
  if (!running) {
    running = new Set()
    runningByStore.set(jobStore, running)
  }
  const active = running
  let claimed = false
  const initial = await withJobStatus(jobStore, jobId, async () => {
    const status = await jobStore.get(jobId)
    if (status && (isTerminal(status) || active.has(jobId))) return status
    const next = await jobStore.patch(jobId, {
      status: 'rendering',
      startedAt: new Date(),
      progress: 0,
    })
    active.add(jobId)
    claimed = true
    return next
  })
  if (!claimed) return initial

  const destination = message.options.outputPath
  let staged: string | undefined
  let pendingProgress = Promise.resolve()
  try {
    let renderError: string | undefined
    try {
      assertSafePath(destination, 'options.outputPath')
      staged = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.part`)
      const argv = buildFfmpegArgs({
        ...message,
        options: { ...message.options, outputPath: staged },
      })
      const child: FfmpegProcess = ffmpegRunner(argv)
      const duration = message.timeline.duration || 1
      let stderrTail = ''
      let progress = 0
      let pending = false
      child.stderr?.on('data', (chunk) => {
        const text = stderrTail + String(chunk)
        stderrTail = text.slice(-128)
        const seconds = parseFfmpegProgressSeconds(text)
        if (seconds === undefined) return
        progress = Math.max(progress, Math.min(1, seconds / duration))
        if (pending) return
        pending = true
        pendingProgress = withJobStatus(jobStore, jobId, async () => {
          if ((await jobStore.get(jobId))?.status === 'rendering') {
            await jobStore.patch(jobId, { progress })
          }
        })
          .catch((_error) => {
            // Progress reporting can resume on the next output chunk.
          })
          .finally(() => {
            pending = false
          })
      })

      renderError = await new Promise<string | undefined>((resolve) => {
        let settled = false
        let timedOut = false
        const terminate = (signal: 'SIGTERM' | 'SIGKILL'): void => {
          try {
            child.kill(signal)
          } catch (_error) {
            // A process that exited between polling and signaling has already stopped.
          }
        }
        const cancelTimer = setInterval(() => {
          void jobStore
            .get(jobId)
            .then((status) => {
              if (!settled && status?.status === 'cancelled') terminate('SIGTERM')
            })
            .catch((_error) => {
              // The timeout still bounds the child if a status read fails.
            })
        }, 250)
        const timeout = setTimeout(() => {
          timedOut = true
          terminate('SIGKILL')
        }, RENDER_TIMEOUT_MS)
        const finish = (error?: string): void => {
          if (settled) return
          settled = true
          clearInterval(cancelTimer)
          clearTimeout(timeout)
          resolve(error)
        }
        child.on('error', (error) => finish(error.message))
        child.on('close', (code) => {
          if (timedOut) finish(`ffmpeg timed out after ${RENDER_TIMEOUT_MS}ms`)
          else finish(code === 0 ? undefined : `ffmpeg exited with code ${String(code)}`)
        })
      })
    } catch (error) {
      renderError = error instanceof Error ? error.message : 'Unable to render video.'
    }

    await pendingProgress
    return await withJobStatus(jobStore, jobId, async () => {
      const snapshot = await jobStore.get(jobId)
      if (snapshot?.status === 'cancelled') return snapshot
      if (!renderError && staged) {
        try {
          renameSync(staged, destination)
        } catch (_error) {
          // File system diagnostics can reveal a private output path.
          renderError = 'Unable to publish the rendered video file.'
        }
      }
      const finishedAt = new Date()
      if (renderError) {
        return jobStore.patch(jobId, { status: 'failed', error: renderError, finishedAt })
      }
      return jobStore.patch(jobId, {
        status: 'completed',
        progress: 1,
        outputUrl: destination,
        finishedAt,
      })
    })
  } finally {
    active.delete(jobId)
    if (staged) rmSync(staged, { force: true })
  }
}
