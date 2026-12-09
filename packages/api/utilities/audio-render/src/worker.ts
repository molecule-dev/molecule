/**
 * Queue worker that consumes {@link AudioRenderJobPayload} messages and
 * spawns ffmpeg to perform the actual mixdown.
 *
 * Decoupling notes:
 * - The ffmpeg binary is invoked via `child_process.spawn` with an argv
 *   array — never via a shell. Caller-controlled paths are sanitised by
 *   {@link sanitizeAudioPath} before they reach the argv (rejects NUL,
 *   newline, and other control characters).
 * - The spawn itself is injected (`processAudioRenderJobOptions.spawn`) so
 *   tests can substitute a fake without re-implementing process trees.
 *
 * @module
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { ReceivedMessage } from '@molecule/api-queue'
import { subscribe } from '@molecule/api-queue'

import { buildFfmpegArgs, sanitizeAudioPath } from './ffmpegCommand.js'
import { getJob, updateJob } from './jobStore.js'
import { DEFAULT_AUDIO_RENDER_QUEUE } from './renderAudio.js'
import type {
  AudioRenderFormat,
  AudioRenderJobPayload,
  AudioRenderOptions,
  RenderJob,
} from './types.js'

/**
 * Function signature compatible with `child_process.spawn`. Exposed as
 * the injection seam for tests.
 */
export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options?: SpawnOptions,
) => ChildProcess

/**
 * Options for {@link processAudioRenderJob}.
 */
export interface ProcessAudioRenderJobOptions {
  /**
   * ffmpeg binary path. When omitted, resolves the `FFMPEG_PATH` environment
   * variable, then falls back to `'ffmpeg'` (resolved on `$PATH`). See
   * {@link resolveFfmpegPath}.
   */
  ffmpegPath?: string
  /** Override `child_process.spawn` for tests. */
  spawn?: SpawnFunction
  /** Maximum time (ms) to allow ffmpeg before killing it. Defaults to 600_000 (10 min). */
  timeoutMs?: number
}

/**
 * Resolve the ffmpeg binary path to spawn. Precedence: an explicit
 * `ffmpegPath` → the `FFMPEG_PATH` environment variable → `'ffmpeg'`
 * (resolved on `$PATH`).
 *
 * @param explicit - An explicit path from {@link ProcessAudioRenderJobOptions}.
 * @returns The binary path/name to spawn.
 */
export const resolveFfmpegPath = (explicit?: string): string => {
  if (explicit !== undefined && explicit.length > 0) return explicit
  const fromEnv = process.env.FFMPEG_PATH
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return 'ffmpeg'
}

/**
 * Turn a spawn failure into a human-actionable message. A raw
 * `spawn ffmpeg ENOENT` gives no hint at the fix; for `ENOENT` this names the
 * resolved binary path and how to point at a real one. Any other error is
 * returned by its own `.message`.
 *
 * @param error - The error thrown/emitted by `child_process.spawn`.
 * @param ffmpegPath - The binary path that failed to spawn.
 * @returns A clear, actionable error message string.
 */
export const describeSpawnFailure = (error: unknown, ffmpegPath: string): string => {
  const err = error instanceof Error ? error : new Error(String(error))
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
    return (
      `ffmpeg not found at '${ffmpegPath}'. Install ffmpeg (e.g. \`apt-get install -y ffmpeg\`) ` +
      `or set the FFMPEG_PATH environment variable (or pass ffmpegPath) to its absolute path.`
    )
  }
  return err.message
}

/**
 * Resolve an options patch into the same merged shape `renderAudio` uses.
 *
 * @param options
 * @internal
 */
const resolveWorkerOptions = (
  options: AudioRenderOptions = {},
): {
  format: AudioRenderFormat
  sampleRate: number
  channels: number
  bitrate?: string
  allowRemoteSources: boolean
} => {
  const format = options.format ?? 'mp3'
  return {
    format,
    sampleRate: options.sampleRate ?? 44100,
    channels: options.channels ?? 2,
    bitrate: options.bitrate ?? (format === 'mp3' ? '192k' : undefined),
    allowRemoteSources: options.allowRemoteSources === true,
  }
}

/**
 * Result of a single render attempt.
 */
export interface ProcessAudioRenderJobResult {
  jobId: string
  status: RenderJob['status']
  outputPath?: string
  exitCode?: number | null
  error?: string
  /** The exact argv passed to ffmpeg — useful for diagnostics in tests. */
  ffmpegArgs: string[]
}

const runningAudioJobs = new Set<string>()

/**
 * Process a single render-job payload: build the ffmpeg argv, spawn
 * ffmpeg, await exit, and update the job-store entry to match.
 *
 * Intended to be wired into a queue subscription via
 * {@link startAudioRenderWorker}, but exported on its own so callers
 * with custom queue topologies can drive the work directly.
 *
 * @param payload - The job payload received from the queue.
 * @param processOptions - Optional spawn / timeout overrides.
 * @returns A summary of the attempt suitable for logging.
 */
export const processAudioRenderJob = async (
  payload: AudioRenderJobPayload,
  processOptions: ProcessAudioRenderJobOptions = {},
): Promise<ProcessAudioRenderJobResult> => {
  const ffmpegPath = resolveFfmpegPath(processOptions.ffmpegPath)
  const spawn = processOptions.spawn ?? nodeSpawn
  const timeoutMs = processOptions.timeoutMs ?? 600_000

  const output = sanitizeAudioPath(payload.outputPath, 'outputPath')
  const staged = join(dirname(output), `.${basename(output)}.${randomUUID()}.part`)
  const merged = resolveWorkerOptions({ ...payload.options, format: payload.format })
  const command = buildFfmpegArgs(payload.session, merged, staged)
  const jobId = payload.jobId

  const current = getJob(jobId)
  if (current && ['cancelled', 'completed', 'failed'].includes(current.status)) {
    return { jobId, status: current.status, ffmpegArgs: command.args }
  }
  if (runningAudioJobs.has(jobId)) {
    return { jobId, status: 'processing', ffmpegArgs: command.args }
  }

  runningAudioJobs.add(jobId)
  try {
    updateJob(jobId, { status: 'processing', startedAt: new Date() })
    const result = await new Promise<{ exitCode?: number | null; error?: string }>((resolve) => {
      let child: ChildProcess
      try {
        child = spawn(ffmpegPath, command.args, { stdio: 'ignore' })
      } catch (error) {
        resolve({ error: describeSpawnFailure(error, ffmpegPath) })
        return
      }

      let timedOut = false
      const timeoutHandle = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)

      child.once('error', (error: Error) => {
        clearTimeout(timeoutHandle)
        resolve({ error: describeSpawnFailure(error, ffmpegPath) })
      })
      child.once('close', (exitCode: number | null) => {
        clearTimeout(timeoutHandle)
        if (timedOut) {
          resolve({ exitCode, error: `ffmpeg timed out after ${timeoutMs}ms` })
        } else if (exitCode !== 0) {
          resolve({ exitCode, error: `ffmpeg exited with code ${exitCode}` })
        } else {
          resolve({ exitCode })
        }
      })
    })

    const { exitCode } = result
    if (getJob(jobId)?.status === 'cancelled') {
      return { jobId, status: 'cancelled', exitCode, ffmpegArgs: command.args }
    }
    let error = result.error
    if (!error) {
      try {
        // Move the staged file and commit the terminal state in one event-loop turn.
        renameSync(staged, output)
      } catch (_error) {
        // File system details can reveal a private path.
        error = 'Unable to publish the rendered audio file.'
      }
    }

    const finishedAt = new Date()
    if (error) {
      updateJob(jobId, { status: 'failed', error, finishedAt })
      return { jobId, status: 'failed', exitCode, error, ffmpegArgs: command.args }
    }
    updateJob(jobId, { status: 'completed', finishedAt })
    return { jobId, status: 'completed', outputPath: output, exitCode, ffmpegArgs: command.args }
  } finally {
    runningAudioJobs.delete(jobId)
    rmSync(staged, { force: true })
  }
}

/**
 * Options for {@link startAudioRenderWorker}.
 */
export interface StartAudioRenderWorkerOptions extends ProcessAudioRenderJobOptions {
  /** Queue name to subscribe to. Defaults to `'audio-render'`. */
  queueName?: string
  /** Called whenever a job completes (success, failure, or cancellation). */
  onJobComplete?: (result: ProcessAudioRenderJobResult) => void
}

/**
 * Subscribe to the render queue and process every incoming job.
 *
 * @param options - Queue name + spawn / timeout overrides.
 * @returns The unsubscribe function returned by `subscribe()`.
 * @throws {Error} If no queue provider is bonded.
 */
export const startAudioRenderWorker = (
  options: StartAudioRenderWorkerOptions = {},
): (() => void) => {
  const queueName = options.queueName ?? DEFAULT_AUDIO_RENDER_QUEUE
  const timeoutMs = options.timeoutMs ?? 600_000

  return subscribe<AudioRenderJobPayload>(
    queueName,
    async (message: ReceivedMessage<AudioRenderJobPayload>) => {
      const payload: AudioRenderJobPayload = {
        ...message.body,
        jobId: message.body.jobId || message.id,
      }
      try {
        const result = await processAudioRenderJob(payload, {
          ffmpegPath: options.ffmpegPath,
          spawn: options.spawn,
          timeoutMs,
        })
        await message.ack()
        options.onJobComplete?.(result)
      } catch (err) {
        // processAudioRenderJob already updates the job-store on failure,
        // but if something throws *outside* its promise we still want to
        // ack so the message doesn't loop forever.
        const error = err instanceof Error ? err.message : String(err)
        updateJob(payload.jobId, { status: 'failed', error, finishedAt: new Date() })
        await message.ack()
        options.onJobComplete?.({
          jobId: payload.jobId,
          status: 'failed',
          error,
          ffmpegArgs: [],
        })
      }
    },
    { visibilityTimeout: timeoutMs / 1000 + 10 },
  )
}
