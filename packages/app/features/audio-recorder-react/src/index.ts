/**
 * Microphone recording controls for React DOM and React Native.
 *
 * @example
 * ```tsx
 * import { AudioRecorder } from '@molecule/app-audio-recorder-react'
 *
 * <AudioRecorder
 *   maxDurationSeconds={120}
 *   onRecorded={({ file }) => {
 *     const form = new FormData()
 *     file.appendTo(form, 'voiceNote')
 *     void fetch('/voice-notes', { method: 'POST', body: form })
 *   }}
 * />
 * ```
 *
 * @remarks
 * The browser entry works on secure origins and uses MediaRecorder by default.
 * On React Native, bond a recording provider in setupProviders(). For Expo SDK
 * 53, use `@molecule/app-audio-recording-expo` and configure its microphone plugin.
 * Add `"expo-audio"` to `expo.plugins` in app.json when configuring Expo manually.
 * Set up the provider before rendering the app:
 *
 * ```ts
 * import { setProvider } from '@molecule/app-audio-recording'
 * import { provider } from '@molecule/app-audio-recording-expo'
 *
 * setProvider(provider)
 * ```
 *
 * Both entries honor an explicitly bonded provider. The microphone is requested
 * when the user presses Record. The result includes the encoded Blob, its MIME
 * type, active duration and a PickedFile for byte reads and multipart upload.
 * Paused time does not count toward maxDurationSeconds.
 *
 * @module
 */

export * from './AudioRecorder.js'
export * from './types.js'
