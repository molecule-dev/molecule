/**
 * Browser MediaRecorder format negotiation and results.
 *
 * @module
 */

import type { AudioRecording } from '@molecule/app-audio-recording'
import { fromBrowserFile } from '@molecule/app-filesystem'

const extensions: Readonly<Record<string, string>> = {
  'audio/aac': '.aac',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
}

/**
 * Negotiates a preferred format before constructing a MediaRecorder.
 *
 * @param recorder - The browser's MediaRecorder constructor.
 * @param mimeType - The caller's preferred format.
 * @returns Options for a supported preference, or undefined for the browser default.
 */
export function getMediaRecorderOptions(
  recorder: typeof MediaRecorder,
  mimeType?: string,
): MediaRecorderOptions | undefined {
  return mimeType && recorder.isTypeSupported?.(mimeType) ? { mimeType } : undefined
}

/**
 * Recognizes browser errors that mean microphone access was denied.
 *
 * @param cause - The failure from the microphone permission request.
 * @returns Whether access failed with a browser permission error.
 */
export function isMicrophonePermissionError(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'name' in cause &&
    (cause.name === 'NotAllowedError' || cause.name === 'SecurityError')
  )
}

/**
 * Packages recorded chunks for existing Blob consumers and portable uploads.
 *
 * @param chunks - Data emitted by MediaRecorder.
 * @param recorderMimeType - The format reported by MediaRecorder.
 * @param durationSeconds - Active recording time in whole seconds.
 * @returns The same encoded bytes as a Blob and a portable file.
 */
export function createBrowserAudioRecording(
  chunks: Blob[],
  recorderMimeType: string,
  durationSeconds: number,
): AudioRecording {
  const mimeType = recorderMimeType || chunks.find((chunk) => chunk.type)?.type || 'audio/webm'
  const blob = new Blob(chunks, { type: mimeType })
  const extension = extensions[blob.type.split(';', 1)[0]?.trim() ?? ''] ?? ''
  const file = fromBrowserFile(new File([blob], `recording${extension}`, { type: blob.type }))
  return { blob, mimeType, durationSeconds, file }
}
