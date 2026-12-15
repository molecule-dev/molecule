/**
 * Public audio recorder types.
 *
 * @module
 */

import type { ReactNode } from 'react'

import type { AudioRecording as RecordedAudio } from '@molecule/app-audio-recording'

/** Recorder lifecycle states. */
export type AudioRecorderState = 'idle' | 'recording' | 'paused' | 'processed' | 'error'

/** Result emitted once after the recording provider finalizes the audio. */
export type AudioRecording = RecordedAudio

/** Props for {@link AudioRecorder}. */
export interface AudioRecorderProps {
  /**
   * Called once a recording finishes. Upload or persist its blob or portable file.
   */
  onRecorded: (rec: AudioRecording) => void
  /**
   * Called when recording fails. The controls also show a translated error message.
   */
  onError?: (err: Error) => void
  /**
   * Preferred MIME type. The provider chooses a supported encoding and reports its actual type.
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
   * take, …).
   */
  children?: ReactNode
}
