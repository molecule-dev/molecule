/**
 * Recorder controls and lifecycle shared by React DOM and React Native.
 *
 * @module
 */

import { type ReactElement, useCallback, useEffect, useRef, useState } from 'react'

import {
  getProvider,
  type RecordingError,
  type RecordingProvider,
  type RecordingSession,
} from '@molecule/app-audio-recording'
import { getLogger } from '@molecule/app-logger'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

import type { AudioRecorderProps, AudioRecorderState } from './types.js'

interface Attempt {
  controller: AbortController
  session?: RecordingSession
  finishing: boolean
}

type ErrorCode = RecordingError['code'] | 'missing-provider'
type TransportAction = 'pause' | 'resume' | 'stop'

const statusText: Record<AudioRecorderState, { key: string; label: string }> = {
  idle: { key: 'audioRecorder.statusIdle', label: 'Ready to record' },
  recording: { key: 'audioRecorder.statusRecording', label: 'Recording' },
  paused: { key: 'audioRecorder.statusPaused', label: 'Paused' },
  processed: { key: 'audioRecorder.statusProcessed', label: 'Recorded' },
  error: { key: 'audioRecorder.statusError', label: 'Error' },
}

/** Releases a session after its consumer goes away or its provider throws. */
async function discard(session: RecordingSession): Promise<void> {
  try {
    await session.discard()
  } catch (error) {
    getLogger().warn('Could not discard the audio recording.', { error })
  }
}

/** Formats time as minutes and zero-padded seconds. */
function formatDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Renders the shared recorder state machine and ClassMap controls.
 *
 * @param props - Controls, callbacks and the optional browser provider.
 * @returns The recorder.
 */
export function Recorder({
  onRecorded,
  onError,
  mimeType,
  maxDurationSeconds = 0,
  dataMolId,
  className,
  children,
  fallbackProvider,
}: AudioRecorderProps & { fallbackProvider?: RecordingProvider }): ReactElement {
  const cm = getClassMap()
  const { t } = useTranslation()
  const active = useRef<Attempt | null>(null)
  const callbacks = useRef({ onRecorded, onError })
  const [state, setState] = useState<AudioRecorderState>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState<ErrorCode | null>(null)

  const missingProviderMessage = t(
    'audioRecorder.missingProvider',
    { bond: '@molecule/app-audio-recording-expo', core: '@molecule/app-audio-recording' },
    {
      defaultValue:
        'Configure audio recording in setupProviders(). Import provider from {{bond}} and call setProvider(provider) from {{core}}.',
    },
  )

  useEffect(() => {
    callbacks.current = { onRecorded, onError }
  }, [onRecorded, onError])

  useEffect(
    () => () => {
      const attempt = active.current
      active.current = null
      attempt?.controller.abort()
      if (attempt?.session) void discard(attempt.session)
    },
    [],
  )

  const reportError = useCallback((code: ErrorCode, cause: unknown) => {
    setError(code)
    setState('error')
    callbacks.current.onError?.(
      cause instanceof Error ? cause : new Error('Recording failed', { cause }),
    )
  }, [])

  const failSession = useCallback(
    (attempt: Attempt, cause: unknown) => {
      if (active.current !== attempt) return
      active.current = null
      if (attempt.session) void discard(attempt.session)
      reportError('recording-failed', cause)
    },
    [reportError],
  )

  const transport = useCallback(
    (action: TransportAction) => {
      const attempt = active.current
      const session = attempt?.session
      if (!attempt || !session || attempt.finishing) return
      if (action === 'stop') attempt.finishing = true
      try {
        session[action]()
        if (action === 'pause') {
          setElapsed(Math.floor(session.getDurationSeconds()))
          setState('paused')
        }
        if (action === 'resume') setState('recording')
      } catch (cause) {
        failSession(attempt, cause)
      }
    },
    [failSession],
  )

  useEffect(() => {
    if (state !== 'recording' && state !== 'paused') return
    const timer = setInterval(() => {
      const attempt = active.current
      if (!attempt?.session || attempt.finishing) return
      try {
        const seconds = attempt.session.getDurationSeconds()
        setElapsed(Math.floor(seconds))
        if (maxDurationSeconds > 0 && seconds >= maxDurationSeconds) transport('stop')
      } catch (cause) {
        failSession(attempt, cause)
      }
    }, 250)
    return () => clearInterval(timer)
  }, [failSession, maxDurationSeconds, state, transport])

  /** Acquires the microphone and waits for the session’s one terminal result. */
  async function start(): Promise<void> {
    if (active.current) return
    const provider = getProvider() ?? fallbackProvider
    if (!provider) {
      reportError('missing-provider', new Error(missingProviderMessage))
      return
    }

    const attempt: Attempt = { controller: new AbortController(), finishing: false }
    active.current = attempt
    setError(null)

    let acquisition
    try {
      acquisition = await provider.start({ mimeType, signal: attempt.controller.signal })
    } catch (cause) {
      if (active.current !== attempt) return
      active.current = null
      reportError('start-failed', cause)
      return
    }
    if (active.current !== attempt) {
      if (acquisition.status === 'started') await discard(acquisition.session)
      return
    }
    if (acquisition.status !== 'started') {
      active.current = null
      if (acquisition.status === 'error') {
        reportError(acquisition.error.code, acquisition.error.cause)
      }
      return
    }

    const { session } = acquisition
    attempt.session = session
    setElapsed(0)
    setState('recording')

    let outcome
    try {
      outcome = await session.result
    } catch (cause) {
      failSession(attempt, cause)
      return
    }
    if (active.current !== attempt) return
    active.current = null

    switch (outcome.status) {
      case 'recorded':
        setElapsed(outcome.recording.durationSeconds)
        setState('processed')
        callbacks.current.onRecorded(outcome.recording)
        break
      case 'discarded':
        setElapsed(0)
        setState('idle')
        break
      case 'error':
        reportError(outcome.error.code, outcome.error.cause)
        break
    }
  }

  const recordLabel = t('audioRecorder.record', {}, { defaultValue: 'Record' })
  const pauseLabel = t('audioRecorder.pause', {}, { defaultValue: 'Pause' })
  const resumeLabel = t('audioRecorder.resume', {}, { defaultValue: 'Resume' })
  const stopLabel = t('audioRecorder.stop', {}, { defaultValue: 'Stop' })
  const duration = formatDuration(elapsed)
  const elapsedLabel = t(
    'audioRecorder.elapsed',
    { time: duration },
    { defaultValue: 'Elapsed {{time}}' },
  )
  const status = statusText[state]
  const stateLabel = t(status.key, {}, { defaultValue: status.label })
  const recording = state === 'recording'
  const paused = state === 'paused'

  let errorMessage
  switch (error) {
    case 'missing-provider':
      errorMessage = missingProviderMessage
      break
    case 'unsupported':
      errorMessage = fallbackProvider
        ? t(
            'audioRecorder.unsupported',
            {},
            {
              defaultValue: 'Audio recording is not supported in this browser',
            },
          )
        : t(
            'audioRecorder.unsupportedDevice',
            {},
            {
              defaultValue: 'Audio recording is not supported on this device',
            },
          )
      break
    case 'permission-denied':
      errorMessage = t(
        'audioRecorder.permissionDenied',
        {},
        {
          defaultValue: 'Microphone permission denied. Allow access and try again.',
        },
      )
      break
    case 'start-failed':
    case 'recording-failed':
      errorMessage = t(
        'audioRecorder.error',
        {},
        {
          defaultValue: 'Recording failed. Please try again.',
        },
      )
      break
  }

  const recordClass = cm.cn(
    cm.button({ variant: 'solid', color: 'error', size: 'sm' }),
    cm.touchTargetCompact,
  )
  const transportClass = cm.cn(cm.button({ variant: 'outline', size: 'sm' }), cm.touchTargetCompact)

  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ direction: 'col', gap: 'xs' }), className)}
      data-mol-id={dataMolId ?? 'audio-recorder'}
      data-state={state}
      role="group"
      aria-label={t('audioRecorder.group', {}, { defaultValue: 'Audio recorder' })}
    >
      <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
        <Box
          as="span"
          aria-hidden
          style={{ borderRadius: 5, backgroundColor: recording ? '#e11' : '#888' }}
          webStyle={{
            display: 'inline-block',
            width: 10,
            height: 10,
            borderRadius: '50%',
            backgroundColor: undefined,
            background: recording
              ? 'var(--mol-color-error, #e11)'
              : 'var(--mol-color-on-surface-variant, #888)',
            marginRight: 8,
            verticalAlign: 'middle',
            animation: recording ? 'mol-pulse 1.2s ease-in-out infinite' : undefined,
          }}
        />
        <Text
          as="span"
          className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
          data-mol-id="audio-recorder-status"
          aria-live="polite"
        >
          {stateLabel}
        </Text>
        <Text
          as="span"
          className={cm.textSize('sm')}
          data-mol-id="audio-recorder-elapsed"
          aria-label={elapsedLabel}
        >
          {duration}
        </Text>
      </Box>
      <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
        {!recording && !paused && (
          <Pressable
            as="button"
            type="button"
            onClick={start}
            aria-label={recordLabel}
            data-action="record"
            data-mol-id="audio-recorder-record"
            className={recordClass}
          >
            {recordLabel}
          </Pressable>
        )}
        {recording && (
          <Pressable
            as="button"
            type="button"
            onClick={() => transport('pause')}
            aria-label={pauseLabel}
            data-action="pause"
            data-mol-id="audio-recorder-pause"
            className={transportClass}
          >
            {pauseLabel}
          </Pressable>
        )}
        {paused && (
          <Pressable
            as="button"
            type="button"
            onClick={() => transport('resume')}
            aria-label={resumeLabel}
            data-action="resume"
            data-mol-id="audio-recorder-resume"
            className={transportClass}
          >
            {resumeLabel}
          </Pressable>
        )}
        {(recording || paused) && (
          <Pressable
            as="button"
            type="button"
            onClick={() => transport('stop')}
            aria-label={stopLabel}
            data-action="stop"
            data-mol-id="audio-recorder-stop"
            className={transportClass}
          >
            {stopLabel}
          </Pressable>
        )}
      </Box>
      {errorMessage && (
        <Box
          as="div"
          className={fallbackProvider ? cm.textSize('sm') : cm.cn(cm.textSize('sm'), cm.textError)}
          role="alert"
          data-mol-id="audio-recorder-error"
          webStyle={{ color: 'var(--mol-color-error, #e11)' }}
        >
          {errorMessage}
        </Box>
      )}
      {children}
    </Box>
  )
}
