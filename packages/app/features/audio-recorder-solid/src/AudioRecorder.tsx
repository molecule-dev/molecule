/**
 * Solid mic-permission + MediaRecorder wrapper: a status badge, an elapsed-time
 * readout and the transport buttons, emitting a `Blob` once recording
 * finishes.
 *
 * Solid counterpart of `@molecule/app-audio-recorder-react`'s `AudioRecorder` —
 * the same props (React names), the same DOM for the same input, and the same
 * callbacks.
 *
 * @module
 */

import { type Component, createSignal, onCleanup, Show } from 'solid-js'

import {
  createBrowserAudioRecording,
  getMediaRecorderOptions,
  isMicrophonePermissionError,
} from '@molecule/app-audio-recording-media-recorder'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type { AudioRecorderProps, AudioRecorderState } from './types.js'

/**
 * Format a duration (seconds) as `m:ss`.
 *
 * @param seconds - Duration to format.
 * @returns A short `m:ss` string.
 */
function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * Mic-permission + MediaRecorder UI primitive — emits a `Blob` once the user
 * finishes recording. Pure browser API; no upload, no transcription. Wire to
 * any backend by listening to `onRecorded` and POST-ing the blob.
 *
 * Renders a status badge, an elapsed-time readout, and three buttons:
 * Record (idle/processed) → Pause/Resume + Stop (recording/paused). All button
 * labels and status text flow through `t()` with English `defaultValue`
 * fallbacks; drop in a companion locale bond to translate.
 *
 * Styling is delegated to `getClassMap()` — no Tailwind / raw class names.
 * Content passed as children renders under the recorder controls.
 *
 * @param props - Component props (see {@link AudioRecorderProps}).
 * @returns The rendered recorder.
 */
export const AudioRecorder: Component<AudioRecorderProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()

  const [state, setState] = createSignal<AudioRecorderState>('idle')
  const [elapsed, setElapsed] = createSignal(0)
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null)

  let recorder: MediaRecorder | null = null
  let stream: MediaStream | null = null
  let chunks: Blob[] = []
  let tick: ReturnType<typeof setInterval> | null = null
  let startedAt = 0
  let pausedAccum = 0
  let pausedAt: number | null = null
  let stoppedDuration: number | undefined
  let pendingAcquisition: AbortController | undefined

  /**
   * Computes the final recording duration from the refs at stop time (React's
   * `elapsedFromRefs`).
   *
   * @returns Active duration in seconds.
   */
  const elapsedFromRefs = (): number => {
    const now = Date.now()
    const pausedNow = pausedAt ? now - pausedAt : 0
    const totalPaused = pausedAccum + pausedNow
    return Math.max(0, (now - startedAt - totalPaused) / 1000)
  }

  /** Stops the elapsed-time interval, if one is running. */
  const stopTick = (): void => {
    if (tick) {
      clearInterval(tick)
      tick = null
    }
  }

  /**
   * Starts the elapsed-time interval (React's `startTick`), auto-stopping the
   * recorder once the limit is reached.
   *
   * @param limit - The max duration captured when the recording started.
   */
  const startTick = (limit: number): void => {
    stopTick()
    tick = setInterval(() => {
      if (stoppedDuration !== undefined) return
      const seconds = elapsedFromRefs()
      setElapsed(Math.floor(seconds))
      if (limit > 0 && seconds >= limit) handleStop()
    }, 250)
  }

  /** Releases the captured microphone and invalidates its recorder callbacks. */
  function releaseCapture(): void {
    stopTick()
    recorder = null
    stream?.getTracks().forEach((track) => track.stop())
    stream = null
    chunks = []
    stoppedDuration = undefined
  }

  /** Starts a recording (React's `handleStart`): mic permission, then MediaRecorder. */
  const handleStart = async (): Promise<void> => {
    if (pendingAcquisition || recorder) return

    setErrorMessage(null)
    chunks = []
    pausedAccum = 0
    pausedAt = null

    const Ctor = typeof MediaRecorder === 'undefined' ? undefined : MediaRecorder
    if (!Ctor) {
      const err = new Error('MediaRecorder is not supported in this environment')
      setErrorMessage(
        t(
          'audioRecorder.unsupported',
          {},
          { defaultValue: 'Audio recording is not supported in this browser' },
        ),
      )
      setState('error')
      props.onError?.(err)
      return
    }

    const requestedMime = props.mimeType
    const acquisition = new AbortController()
    pendingAcquisition = acquisition
    try {
      const md = globalThis.navigator?.mediaDevices
      if (!md?.getUserMedia) {
        throw new Error('Microphone access (getUserMedia) is not available')
      }
      const nextStream = await md.getUserMedia({ audio: true })
      if (acquisition.signal.aborted) {
        nextStream.getTracks().forEach((track) => track.stop())
        return
      }
      stream = nextStream

      const rec = new Ctor(nextStream, getMediaRecorderOptions(Ctor, requestedMime))
      recorder = rec

      rec.addEventListener('dataavailable', (e: BlobEvent) => {
        if (recorder === rec && e.data.size > 0) chunks.push(e.data)
      })
      rec.addEventListener('stop', () => {
        if (recorder !== rec) return
        const recordedChunks = chunks
        const durationSeconds = stoppedDuration ?? Math.floor(elapsedFromRefs())
        releaseCapture()
        const result = createBrowserAudioRecording(recordedChunks, rec.mimeType, durationSeconds)
        setElapsed(durationSeconds)
        setState('processed')
        props.onRecorded(result)
      })
      rec.addEventListener('error', () => {
        if (recorder !== rec) return
        releaseCapture()
        const err = new Error('Recording failed')
        setErrorMessage(
          t('audioRecorder.error', {}, { defaultValue: 'Recording failed. Please try again.' }),
        )
        setState('error')
        props.onError?.(err)
      })

      startedAt = Date.now()
      setElapsed(0)
      rec.start()
      startTick(props.maxDurationSeconds ?? 0)
      setState('recording')
    } catch (error) {
      if (acquisition.signal.aborted) return
      const permissionDenied = stream === null && isMicrophonePermissionError(error)
      releaseCapture()
      const message = !permissionDenied
        ? t('audioRecorder.error', {}, { defaultValue: 'Recording failed. Please try again.' })
        : t(
            'audioRecorder.permissionDenied',
            {},
            { defaultValue: 'Microphone permission denied. Allow access and try again.' },
          )
      setErrorMessage(message)
      setState('error')
      props.onError?.(error instanceof Error ? error : new Error(message, { cause: error }))
    } finally {
      pendingAcquisition = undefined
    }
  }

  /** Pauses a recording (React's `handlePause`). */
  const handlePause = (): void => {
    const rec = recorder
    if (!rec || rec.state !== 'recording') return
    try {
      rec.pause()
      pausedAt = Date.now()
      setState('paused')
    } catch (err) {
      props.onError?.(err instanceof Error ? err : new Error('Pause failed'))
    }
  }

  /** Resumes a paused recording (React's `handleResume`). */
  const handleResume = (): void => {
    const rec = recorder
    if (!rec || rec.state !== 'paused') return
    try {
      rec.resume()
      if (pausedAt) {
        pausedAccum += Date.now() - pausedAt
        pausedAt = null
      }
      setState('recording')
    } catch (err) {
      props.onError?.(err instanceof Error ? err : new Error('Resume failed'))
    }
  }

  /** Stops a recording (React's `handleStop`). */
  const handleStop = (): void => {
    const rec = recorder
    if (!rec || rec.state === 'inactive' || stoppedDuration !== undefined) return
    stoppedDuration = Math.floor(elapsedFromRefs())
    try {
      rec.stop()
    } catch (err) {
      stoppedDuration = undefined
      props.onError?.(err instanceof Error ? err : new Error('Stop failed'))
    }
  }

  // Cleanup on unmount.
  onCleanup(() => {
    pendingAcquisition?.abort()
    const rec = recorder
    releaseCapture()
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop()
      } catch (_error) {
        // Best-effort cleanup on unmount; recorder may already be inactive or torn down.
      }
    }
  })

  /**
   * The recording dot's inline style — only what ClassMap cannot express
   * (React's `dotStyle`).
   *
   * @returns The dot's style declarations.
   */
  const dotStyle = (): Record<string, string> => ({
    display: 'inline-block',
    width: '10px',
    height: '10px',
    'border-radius': '50%',
    background:
      state() === 'recording'
        ? 'var(--mol-color-error, #e11)'
        : 'var(--mol-color-on-surface-variant, #888)',
    'margin-right': '8px',
    'vertical-align': 'middle',
    ...(state() === 'recording' ? { animation: 'mol-pulse 1.2s ease-in-out infinite' } : {}),
  })

  /** The Record button's label. */
  const recordLabel = (): string => t('audioRecorder.record', {}, { defaultValue: 'Record' })
  /** The Pause button's label. */
  const pauseLabel = (): string => t('audioRecorder.pause', {}, { defaultValue: 'Pause' })
  /** The Resume button's label. */
  const resumeLabel = (): string => t('audioRecorder.resume', {}, { defaultValue: 'Resume' })
  /** The Stop button's label. */
  const stopLabel = (): string => t('audioRecorder.stop', {}, { defaultValue: 'Stop' })
  /** The elapsed readout's accessible name. */
  const elapsedLabel = (): string =>
    t(
      'audioRecorder.elapsed',
      { time: formatDuration(elapsed()) },
      { defaultValue: 'Elapsed {{time}}' },
    )
  /** The status badge's text. */
  const stateLabel = (): string =>
    state() === 'recording'
      ? t('audioRecorder.statusRecording', {}, { defaultValue: 'Recording' })
      : state() === 'paused'
        ? t('audioRecorder.statusPaused', {}, { defaultValue: 'Paused' })
        : state() === 'processed'
          ? t('audioRecorder.statusProcessed', {}, { defaultValue: 'Recorded' })
          : state() === 'error'
            ? t('audioRecorder.statusError', {}, { defaultValue: 'Error' })
            : t('audioRecorder.statusIdle', {}, { defaultValue: 'Ready to record' })

  // Transport actions go through the design system so they match every other
  // labelled action in the app: Record is the one coloured call to action
  // (record-red), the rest are equal-weight outline controls.
  const recordClass = (): string =>
    cm.cn(cm.button({ variant: 'solid', color: 'error', size: 'sm' }), cm.touchTargetCompact)
  const transportClass = (): string =>
    cm.cn(cm.button({ variant: 'outline', size: 'sm' }), cm.touchTargetCompact)
  const wrapperClass = (): string =>
    cm.cn(cm.flex({ direction: 'col', gap: 'xs' }), props.className)
  const rowClass = (): string => cm.flex({ align: 'center', gap: 'sm' })
  const statusClass = (): string => cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))

  const showRecord = (): boolean =>
    state() === 'idle' || state() === 'processed' || state() === 'error'
  const showPause = (): boolean => state() === 'recording'
  const showResume = (): boolean => state() === 'paused'
  const showStop = (): boolean => state() === 'recording' || state() === 'paused'

  return (
    <div
      class={wrapperClass()}
      data-mol-id={props.dataMolId ?? 'audio-recorder'}
      data-state={state()}
      role="group"
      aria-label={t('audioRecorder.group', {}, { defaultValue: 'Audio recorder' })}
    >
      <div class={rowClass()}>
        <span aria-hidden="true" style={dotStyle()} />
        <span class={statusClass()} data-mol-id="audio-recorder-status" aria-live="polite">
          {stateLabel()}
        </span>
        <span
          class={cm.textSize('sm')}
          data-mol-id="audio-recorder-elapsed"
          aria-label={elapsedLabel()}
        >
          {formatDuration(elapsed())}
        </span>
      </div>

      <div class={rowClass()}>
        <Show when={showRecord()}>
          <button
            type="button"
            onClick={() => void handleStart()}
            aria-label={recordLabel()}
            data-action="record"
            data-mol-id="audio-recorder-record"
            class={recordClass()}
          >
            {recordLabel()}
          </button>
        </Show>
        <Show when={showPause()}>
          <button
            type="button"
            onClick={handlePause}
            aria-label={pauseLabel()}
            data-action="pause"
            data-mol-id="audio-recorder-pause"
            class={transportClass()}
          >
            {pauseLabel()}
          </button>
        </Show>
        <Show when={showResume()}>
          <button
            type="button"
            onClick={handleResume}
            aria-label={resumeLabel()}
            data-action="resume"
            data-mol-id="audio-recorder-resume"
            class={transportClass()}
          >
            {resumeLabel()}
          </button>
        </Show>
        <Show when={showStop()}>
          <button
            type="button"
            onClick={handleStop}
            aria-label={stopLabel()}
            data-action="stop"
            data-mol-id="audio-recorder-stop"
            class={transportClass()}
          >
            {stopLabel()}
          </button>
        </Show>
      </div>

      <Show when={errorMessage()}>
        <div
          class={cm.textSize('sm')}
          role="alert"
          data-mol-id="audio-recorder-error"
          style={{ color: 'var(--mol-color-error, #e11)' }}
        >
          {errorMessage()}
        </div>
      </Show>
      {props.children}
    </div>
  )
}
