/**
 * Portable microphone recording contracts.
 *
 * @module
 */

import type { PickedFile } from '@molecule/app-filesystem'

/** The encoded audio and its portable upload representation. */
export interface AudioRecording {
  /** The encoded bytes as a Blob, including on devices. */
  blob: Blob
  /** MIME type of the audio actually captured. */
  mimeType: string
  /** Active time in whole seconds, excluding pauses. */
  durationSeconds: number
  /** The same recording with its filename, byte reader, and multipart helper. */
  file: PickedFile
}

/** A recording failure that a consumer can present without platform-specific branching. */
export interface RecordingError {
  /** Where recording failed. Only permission failures use `permission-denied`. */
  code: 'unsupported' | 'permission-denied' | 'start-failed' | 'recording-failed'
  /** The platform error, when available. */
  cause?: unknown
}

/** The single terminal outcome of a started session. */
export type RecordingResult =
  | { status: 'recorded'; recording: AudioRecording }
  | { status: 'discarded' }
  | { status: 'error'; error: RecordingError }

/** One active microphone acquisition and its recording. */
export interface RecordingSession {
  /** Settles once after releasing the microphone, including on platform-initiated completion. */
  readonly result: Promise<RecordingResult>
  /** Reads the active duration in seconds with subsecond precision. */
  getDurationSeconds(): number
  /** Pauses capture, preserving the bytes and active duration so far. */
  pause(): void
  /** Continues a paused recording without counting time spent paused. */
  resume(): void
  /** Requests finalization. Repeated requests share the same result. */
  stop(): void
  /** Releases acquisition and discards bytes that have not been delivered. */
  discard(): Promise<void>
}

/** Options for acquiring the microphone and starting capture. */
export interface RecordingOptions {
  /** Preferred MIME type. The provider can fall back to its supported format. */
  mimeType?: string
  /** Cancels acquisition. After a session starts, use its `discard()` method. */
  signal?: AbortSignal
}

/** The outcome of acquiring the microphone and starting capture. */
export type RecordingStartResult =
  | { status: 'started'; session: RecordingSession }
  | { status: 'discarded' }
  | { status: 'error'; error: RecordingError }

/** Provider for acquiring the microphone and recording audio. */
export interface RecordingProvider {
  /**
   * Acquires microphone access and starts capture.
   *
   * @param options - Preferred format and cancellation for acquisition.
   * @returns A running session or its acquisition outcome.
   */
  start(options?: RecordingOptions): Promise<RecordingStartResult>
}
