import type { AudioRecorder, RecordingStatus } from 'expo-audio'
import { deleteAsync } from 'expo-file-system'
import { AppState, type AppStateStatus, Platform } from 'react-native'

import type { RecordingResult, RecordingSession } from '@molecule/app-audio-recording'
import { getLogger } from '@molecule/app-logger'

import { readRecording } from './recorded-file.js'

type Finish = 'stop' | 'native' | 'discard' | 'error'

/** Owns one Expo recorder from preparation through native release. */
export class ExpoRecordingSession implements RecordingSession {
  private resolveResult?: (result: RecordingResult) => void
  readonly result = new Promise<RecordingResult>((resolve) => {
    this.resolveResult = resolve
  })

  private completion?: Promise<void>
  private completed = false
  private duration = 0
  private userPaused = false
  private backgrounded = false
  private nativeError?: Error
  private nativeFinished = false
  private nativeUri?: string
  private readonly fileRead = new AbortController()
  private statusSubscription?: ReturnType<AudioRecorder['addListener']>
  private appStateSubscription?: ReturnType<typeof AppState.addEventListener>

  constructor(
    private readonly recorder: AudioRecorder,
    private readonly restoreMode: () => Promise<void>,
  ) {}

  /** Begins the prepared recorder and attaches its lifecycle observers. */
  start(): void {
    this.statusSubscription = this.recorder.addListener('recordingStatusUpdate', this.onStatus)
    this.appStateSubscription = AppState.addEventListener('change', this.onAppState)
    this.recorder.record()
    if (!this.recorder.getStatus().isRecording) {
      throw new Error('Expo audio could not start the prepared recorder.')
    }
  }

  /** Reads the active time before stop can reset the native duration. */
  getDurationSeconds(): number {
    if (!this.completion) {
      try {
        this.readDuration()
      } catch (error) {
        this.fail(error)
      }
    }
    return this.duration
  }

  /** Pauses until an explicit resume, even if the app is backgrounded. */
  pause(): void {
    this.userPaused = true
    this.updateRecording()
  }

  /** Resumes if the app is in the foreground. */
  resume(): void {
    this.userPaused = false
    this.updateRecording()
  }

  /** Finalizes the audio, once. */
  stop(): void {
    void this.finish('stop')
  }

  /** Releases the microphone and drops any undelivered result. */
  discard(): Promise<void> {
    if (!this.completed) this.fileRead.abort()
    return this.finish('discard')
  }

  private readonly onAppState = (state: AppStateStatus): void => {
    if (state !== 'active' && state !== 'background') return
    this.backgrounded = state === 'background'
    this.updateRecording()
  }

  private readonly onStatus = (status: RecordingStatus): void => {
    if (status.hasError) {
      this.fail(new Error(status.error ?? 'Expo audio reported a recording error.'))
    } else if (status.isFinished) {
      this.nativeFinished = true
      this.nativeUri = status.url ?? undefined
      void this.finish('native')
    }
  }

  /** Finishes a recording whose native operation failed. */
  private fail(cause: unknown): void {
    this.nativeError ??= new Error('Expo audio recording failed.', { cause })
    void this.finish('error')
  }

  /** Retains the last active duration if native finalization has reset its counter. */
  private readDuration(): void {
    const { durationMillis } = this.recorder.getStatus()
    if (Number.isFinite(durationMillis)) {
      this.duration = Math.max(this.duration, durationMillis / 1000)
    }
  }

  /** Reconciles the native state with the user's pause and app visibility. */
  private updateRecording(): void {
    if (this.completion) return
    try {
      const shouldRecord = !this.userPaused && !this.backgrounded
      if (shouldRecord === this.recorder.getStatus().isRecording) return
      if (shouldRecord) {
        this.recorder.record()
      } else {
        this.recorder.pause()
        this.readDuration()
      }
    } catch (error) {
      this.fail(error)
    }
  }

  /** Shares one cleanup and result across all finalization triggers. */
  private finish(reason: Finish): Promise<void> {
    // Set the guard before stop can synchronously send a native event.
    this.completion ??= Promise.resolve().then(() => this.complete(reason))
    return this.completion
  }

  /** Releases native resources before reading or deleting the recording file. */
  private async complete(reason: Finish): Promise<void> {
    const finalize = !this.fileRead.signal.aborted && !this.nativeError
    let uri: string | undefined
    let error: unknown
    try {
      uri = this.recorder.uri || this.nativeUri
      if (finalize) this.readDuration()
    } catch (cause) {
      error = cause
    }

    // SDK 53’s iOS release hook stops active recorders only. Its stop method
    // also closes a paused recording, and is a no-op before record.
    if (!this.nativeFinished && (Platform.OS === 'ios' || (reason === 'stop' && finalize))) {
      try {
        await this.recorder.stop()
        uri = this.recorder.uri || uri
      } catch (cause) {
        error ??= cause
      }
    }

    try {
      try {
        this.appStateSubscription?.remove()
      } finally {
        this.statusSubscription?.remove()
      }
    } catch (cause) {
      error ??= cause
    }
    try {
      this.recorder.release()
    } catch (cause) {
      error ??= cause
    }
    await this.restoreMode()

    if (uri?.startsWith('/')) uri = `file://${uri}`
    let result: RecordingResult
    try {
      if (this.fileRead.signal.aborted) {
        result = { status: 'discarded' }
      } else {
        if (this.nativeError) throw this.nativeError
        if (error) throw error
        if (!uri) throw new Error('Expo audio did not return a recording file.')
        const recording = await readRecording(uri, Math.floor(this.duration), this.fileRead.signal)
        result = this.fileRead.signal.aborted
          ? { status: 'discarded' }
          : { status: 'recorded', recording }
      }
    } catch (cause) {
      result = this.fileRead.signal.aborted
        ? { status: 'discarded' }
        : { status: 'error', error: { code: 'recording-failed', cause } }
    }

    if (result.status !== 'recorded' && uri) {
      try {
        await deleteAsync(uri, { idempotent: true })
      } catch (cause) {
        getLogger().warn('Could not delete the unused Expo recording file.', { error: cause })
      }
    }
    this.completed = true
    this.resolveResult?.(result)
  }
}
