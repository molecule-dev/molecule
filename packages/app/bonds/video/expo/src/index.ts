/**
 * Video playback on iOS and Android using Expo SDK 53.
 *
 * @example
 * ```ts
 * import { setProvider } from '@molecule/app-video'
 * import { provider } from '@molecule/app-video-expo'
 *
 * setProvider(provider)
 * ```
 *
 * @remarks
 * Wire this provider in an Expo app before mounting the React Native VideoPlayer.
 * Rebuild an existing development client after installing expo-video. For an
 * imperative player, call `createPlayer` from the native video entry, mount
 * the returned `view` inside a sized parent, and call `player.destroy()`
 * when the session is no longer needed.
 * HLS adapts automatically. Explicit quality choices select among the sources
 * you supply. Embedded subtitle tracks use the platform player. The React video
 * player renders external WebVTT captions in its own controls.
 * For picture-in-picture, enable `supportsPictureInPicture` in the expo-video
 * config plugin and rebuild the app. On Android, use the system controls
 * to leave picture-in-picture.
 *
 * @module
 */

export * from './provider.js'
