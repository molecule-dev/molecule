/**
 * Browser microphone acquisition and MediaRecorder sessions.
 *
 * @module
 */

import type {
  RecordingProvider,
  RecordingResult,
  RecordingSession,
} from '@molecule/app-audio-recording'

import {
  createBrowserAudioRecording,
  getMediaRecorderOptions,
  isMicrophonePermissionError,
} from './browser-recording.js'

/**
 * Releases every track acquired for one recording.
 *
 * @param stream - The acquired microphone stream.
 */
function releaseStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}

/**
 * Starts collecting one recorder's data and owns its stream until finalization.
 *
 * @param recorder - The negotiated browser recorder.
 * @param stream - The acquired microphone stream.
 * @returns The session.
 */
function startSession(recorder: MediaRecorder, stream: MediaStream): RecordingSession {
  const chunks: Blob[] = []
  let settleResult: ((outcome: RecordingResult) => void) | undefined
  const result = new Promise<RecordingResult>((resolve) => {
    settleResult = resolve
  })
  let runningSince: number | undefined
  let elapsedMs = 0
  let finishing = false
  let settled = false

  /** Reads the live session clock. */
  function getDurationSeconds(): number {
    return (elapsedMs + (runningSince === undefined ? 0 : performance.now() - runningSince)) / 1000
  }

  /** Accumulates the current recording interval before pausing or finishing. */
  function freezeDuration(): void {
    elapsedMs = getDurationSeconds() * 1000
    runningSince = undefined
  }

  /** Disconnects the listeners before the stream is released. */
  function detach(): void {
    recorder.removeEventListener('dataavailable', onData)
    recorder.removeEventListener('stop', onStop)
    recorder.removeEventListener('error', onError)
  }

  /** Publishes the first terminal result and tears down the stream. */
  function complete(outcome: RecordingResult): void {
    if (settled) return
    settled = true
    freezeDuration()
    detach()
    releaseStream(stream)
    settleResult?.(outcome)
  }

  /** Closes a session that failed during capture. */
  function fail(cause: unknown): void {
    complete({ status: 'error', error: { code: 'recording-failed', cause } })
  }

  /** Collects the nonempty chunks of the negotiated recording. */
  function onData(event: BlobEvent): void {
    if (event.data.size > 0) chunks.push(event.data)
  }

  /** Finalizes the chunks reported before the browser stop event. */
  function onStop(): void {
    if (settled) return
    freezeDuration()
    try {
      const recording = createBrowserAudioRecording(
        chunks,
        recorder.mimeType,
        Math.floor(getDurationSeconds()),
      )
      complete({ status: 'recorded', recording })
    } catch (error) {
      fail(error)
    }
  }

  /** Reads the browser encoder error before releasing the stream. */
  function onError(event: Event): void {
    fail('error' in event ? event.error : new Error('Recording failed'))
  }

  recorder.addEventListener('dataavailable', onData)
  recorder.addEventListener('stop', onStop)
  recorder.addEventListener('error', onError)
  try {
    runningSince = performance.now()
    recorder.start()
  } catch (error) {
    detach()
    throw error
  }

  return {
    result,
    getDurationSeconds,
    pause() {
      if (settled || finishing || recorder.state !== 'recording') return
      try {
        recorder.pause()
        freezeDuration()
      } catch (error) {
        fail(error)
      }
    },
    resume() {
      if (settled || finishing || recorder.state !== 'paused') return
      try {
        recorder.resume()
        runningSince = performance.now()
      } catch (error) {
        fail(error)
      }
    },
    stop() {
      if (settled || finishing) return
      finishing = true
      freezeDuration()
      try {
        if (recorder.state !== 'inactive') recorder.stop()
      } catch (error) {
        fail(error)
      }
    },
    async discard() {
      // Ending every stream track also stops MediaRecorder. Detach first so
      // any queued data/stop events cannot publish a discarded recording.
      complete({ status: 'discarded' })
    },
  }
}

/** Audio recording provider for browsers with MediaRecorder and getUserMedia. */
export const provider: RecordingProvider = {
  async start({ mimeType, signal } = {}) {
    if (signal?.aborted) return { status: 'discarded' }
    const Recorder = globalThis.MediaRecorder
    if (!Recorder) {
      return {
        status: 'error',
        error: {
          code: 'unsupported',
          cause: new Error('MediaRecorder is not supported in this environment'),
        },
      }
    }

    const devices = globalThis.navigator?.mediaDevices
    if (!devices?.getUserMedia) {
      return {
        status: 'error',
        error: {
          code: 'start-failed',
          cause: new Error('Microphone access (getUserMedia) is not available'),
        },
      }
    }

    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({ audio: true })
    } catch (cause) {
      if (signal?.aborted) return { status: 'discarded' }
      const code = isMicrophonePermissionError(cause) ? 'permission-denied' : 'start-failed'
      return { status: 'error', error: { code, cause } }
    }
    if (signal?.aborted) {
      releaseStream(stream)
      return { status: 'discarded' }
    }

    try {
      const recorder = new Recorder(stream, getMediaRecorderOptions(Recorder, mimeType))
      return { status: 'started', session: startSession(recorder, stream) }
    } catch (cause) {
      releaseStream(stream)
      return { status: 'error', error: { code: 'start-failed', cause } }
    }
  },
}
