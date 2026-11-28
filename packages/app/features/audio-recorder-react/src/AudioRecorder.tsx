/**
 * Browser entry for the shared audio recorder.
 *
 * @module
 */

import type { ReactElement } from 'react'

import { provider } from '@molecule/app-audio-recording-media-recorder'

import { Recorder } from './Recorder.js'
import type { AudioRecorderProps } from './types.js'

/**
 * Records microphone audio with the configured provider or browser MediaRecorder.
 *
 * @param props - Recorder controls and result callbacks.
 * @returns The shared recorder controls.
 */
export function AudioRecorder(props: AudioRecorderProps): ReactElement {
  return <Recorder {...props} fallbackProvider={provider} />
}
