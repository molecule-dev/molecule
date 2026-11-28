/**
 * Audio recording in browsers using a microphone stream and MediaRecorder.
 * Unsupported format preferences use the browser's default encoding. Use a
 * secure origin and start recording in response to a user action.
 *
 * @module
 *
 * @example
 * ```ts
 * import { setProvider } from '@molecule/app-audio-recording'
 * import { provider } from '@molecule/app-audio-recording-media-recorder'
 *
 * setProvider(provider)
 * ```
 */

export * from './browser-recording.js'
export * from './provider.js'
