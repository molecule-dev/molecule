/**
 * Video player for React DOM and React Native.
 *
 * The player includes play and pause, seeking, elapsed and total time, mute,
 * fullscreen, and language-tagged WebVTT captions.
 *
 * @example
 * ```tsx
 * import { VideoPlayer } from '@molecule/app-video-player-react'
 *
 * <VideoPlayer
 *   src="https://cdn.example.com/intro.mp4"
 *   poster="https://cdn.example.com/intro-thumb.jpg"
 *   captionsSrc="https://cdn.example.com/intro.vtt"
 *   onEnded={() => console.log('watched to the end')}
 * />
 * ```
 *
 * @remarks
 * The browser entry renders an HTML video element and a named caption track.
 * In an Expo SDK 53 app, use the default video bond selected by mlcl or call
 * `setProvider(provider)` from `@molecule/app-video` with `provider` from
 * `@molecule/app-video-expo` in your app's provider setup.
 * Any React Native video provider can supply the surface through its player's
 * `view` property. The shared controls render through the React UI kit.
 *
 * The player accepts one video URL. Autoplay starts muted. Set `captionsSrc`
 * to a WebVTT URL and `captionsLang` to its BCP 47 language tag (default `en`).
 * `captionsLabel` names the browser's caption track.
 *
 * @module
 */

export * from './types.js'
export * from './VideoPlayer.js'
