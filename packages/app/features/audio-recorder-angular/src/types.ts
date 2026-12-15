/**
 * Types of `@molecule/app-audio-recorder-angular` — the Angular counterpart of
 * `@molecule/app-audio-recorder-react`, same props and DOM.
 *
 * @module
 */

import type { AudioRecording as SharedAudioRecording } from '@molecule/app-audio-recording'

/** Recorder lifecycle states. */
export type AudioRecorderState = 'idle' | 'recording' | 'paused' | 'processed' | 'error'

/** Result emitted via `onRecorded` once a recording finishes. */
export type AudioRecording = SharedAudioRecording

/** Props accepted by {@link AudioRecorder} — the same props the React package accepts. */
export interface AudioRecorderProps {
  /**
   * Called once the user stops recording and the Blob and portable file are ready.
   * Parents are responsible for uploading or persisting the recording.
   */
  onRecorded: (rec: AudioRecording) => void
  /**
   * Called whenever a recording error occurs (permission denied, no
   * MediaRecorder support, hardware failure). Optional — the component
   * surfaces a translated error message regardless.
   */
  onError?: (err: Error) => void
  /**
   * Optional MIME type to request from MediaRecorder. Falls back to the
   * browser's default if unsupported. Common values: `'audio/webm'`,
   * `'audio/mp4'`, `'audio/ogg;codecs=opus'`.
   */
  mimeType?: string
  /**
   * Maximum recording duration (seconds). When reached, recording stops
   * automatically and `onRecorded` fires. `0` (default) means unlimited.
   */
  maxDurationSeconds?: number
  /** `data-mol-id` attribute for AI-agent selectors. */
  dataMolId?: string
  /** Extra classes appended via the ClassMap `cn()` helper. */
  className?: string
  /**
   * Content rendered under the recorder controls (a hint, a preview of the last
   * take, …): the content projected between the host element's tags.
   */
  children?: unknown
}
