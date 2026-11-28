import type { VideoOptions, VideoPlayer, VideoProviderFor } from './types.js'

/** Browser playback options with a required DOM mount target. */
export interface PlayerConfig extends VideoOptions {
  /** Container element or its ID (with or without a leading `#`). */
  container: HTMLElement | string
}

/** Browser video playback with access to the HTML elements and frame capture. */
export interface BrowserVideoPlayer extends VideoPlayer {
  /** Gets the video element created by the provider. */
  getVideoElement(): HTMLVideoElement
  /** Gets the element that hosts the video. */
  getContainer(): HTMLElement
  /** Captures the current frame as a PNG data URL. */
  screenshot(): string
}

/** Creates browser players against a DOM container. */
export type VideoProvider = VideoProviderFor<PlayerConfig, BrowserVideoPlayer>
