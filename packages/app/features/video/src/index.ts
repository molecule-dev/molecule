/**
 * Video player interface for molecule.dev.
 *
 * A unified imperative API for video playback: `createPlayer()` builds a
 * `VideoPlayer` (play/pause/seek/volume/quality/fullscreen/PiP/captions/
 * events) from whatever `VideoProvider` is bonded, with a built-in native
 * HTML5 `<video>` provider as the default.
 *
 * @example
 * ```ts
 * import { createPlayer, setProvider, createNativeVideoProvider } from '@molecule/app-video'
 *
 * // Wire the provider once at startup (defaults to native HTML5 if skipped)
 * setProvider(createNativeVideoProvider())
 *
 * // Create a player imperatively against a DOM container
 * const player = await createPlayer({
 *   container: '#video-root',
 *   sources: [{ src: 'https://example.com/video.mp4', type: 'video/mp4', label: '1080p' }],
 *   poster: 'https://example.com/poster.jpg',
 *   autoplay: false,
 *   controls: true,
 * })
 *
 * player.on('ended', () => console.log('Playback finished'))
 * ```
 *
 * @remarks
 * Use the HTML5 provider for browser playback, `@molecule/app-video-hls` for
 * adaptive HLS in browsers, or `@molecule/app-video-expo` on iOS and Android.
 * Bind a provider with `setProvider()` in your app's setup.
 *
 * Browser `PlayerConfig` requires an HTML container or its ID. Browser
 * factories return a `BrowserVideoPlayer` with HTML element access and
 * frame capture. React Native resolves a separate entry whose setter takes
 * a `NativeVideoProvider`, pairing a host-free factory with its session view.
 * Set `customConditions` to include `react-native` in a device project's
 * tsconfig. Expo's base config and mlcl's React Native scaffold include it.
 *
 * The HTML5 provider fills the container, supports external text tracks, and
 * switches among supplied sources by quality index or label. The supported
 * video formats depend on the browser. For ready-made controls with WebVTT
 * captions see `@molecule/app-video-player-react`.
 *
 * @module
 */

export * from './browser-types.js'
export * from './captions.js'
export * from './player.js'
export * from './provider.js'
export * from './types.js'
export * from './utilities.js'
