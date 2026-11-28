/**
 * Records AAC audio in an M4A file with the Expo SDK 53 microphone API.
 *
 * @module
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/app-audio-recording'
 * import { provider } from '@molecule/app-audio-recording-expo'
 *
 * setProvider(provider)
 * ```
 *
 * Add `["expo-audio", { "microphonePermission": "Allow $(PRODUCT_NAME) to record audio." }]`
 * to `expo.plugins` in the Expo app config. The plugin sets the iOS microphone
 * usage description and adds the Android recording and audio settings permissions.
 * Runtime permission is requested when a recording starts.
 *
 * On iOS, capture and play back in separate steps because Expo SDK 53 can
 * deactivate the recording session when the last player pauses or ends.
 *
 * The browser export uses the MediaRecorder bond. Native recordings return
 * a byte-backed Blob and a portable file; keep any recording needed beyond the
 * app cache lifetime by uploading it or copying it into persistent storage.
 */

export * from './provider.js'
