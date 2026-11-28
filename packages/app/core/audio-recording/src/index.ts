/**
 * Records audio through a swappable provider. Applications bond a provider at
 * startup. Request a session from a user-initiated Record action to acquire
 * the microphone, control capture, and observe its one terminal result.
 *
 * @module
 *
 * @example
 * ```ts
 * import { getProvider, setProvider } from '@molecule/app-audio-recording'
 * import { provider } from '@molecule/app-audio-recording-media-recorder'
 *
 * setProvider(provider)
 *
 * async function startVoiceNote() {
 *   const started = await getProvider()?.start()
 *   if (started?.status !== 'started') return
 *   return started.session
 * }
 * ```
 */

export * from './provider.js'
export * from './types.js'
