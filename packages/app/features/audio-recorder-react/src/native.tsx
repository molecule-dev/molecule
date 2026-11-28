/**
 * Device entry for the shared audio recorder.
 *
 * @module
 */

import type { ReactElement } from 'react'

import { Recorder } from './Recorder.js'
import type { AudioRecorderProps } from './types.js'

export * from './types.js'

/**
 * Records microphone audio through the configured recording provider.
 *
 * @param props - Recorder controls and result callbacks.
 * @returns The shared recorder controls.
 */
export function AudioRecorder(props: AudioRecorderProps): ReactElement {
  return <Recorder {...props} />
}
