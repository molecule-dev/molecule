/**
 * Video provider management for molecule.dev.
 *
 * @module
 */

import { bond, get as bondGet, isBonded } from '@molecule/app-bond'

import type { BrowserVideoPlayer, PlayerConfig, VideoProvider } from './browser-types.js'
import { createNativeVideoProvider } from './player.js'

const BOND_TYPE = 'video'

/**
 * Set the video provider.
 * @param provider - VideoProvider implementation to register.
 */
export const setProvider = (provider: VideoProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Get the current video provider. Falls back to a native HTML5 video
 * provider if none has been explicitly set.
 * @returns The active VideoProvider instance.
 */
export const getProvider = (): VideoProvider => {
  if (!isBonded(BOND_TYPE)) {
    bond(BOND_TYPE, createNativeVideoProvider())
  }
  return requireProvider()
}

/**
 * Get a bonded video provider without creating a fallback.
 * @returns The active provider.
 * @throws {Error} If no provider has been bonded.
 */
export const requireProvider = (): VideoProvider => {
  const provider = bondGet<VideoProvider>(BOND_TYPE)
  if (provider) return provider
  throw new Error('No video provider has been bonded.')
}

/**
 * Check if a video provider has been registered.
 * @returns Whether a VideoProvider has been bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Create a new video player instance using the current provider.
 * @param config - Player configuration (container, source, autoplay, controls, etc.).
 * @returns A VideoPlayer instance for controlling playback.
 */
export const createPlayer = (
  config: PlayerConfig,
): BrowserVideoPlayer | Promise<BrowserVideoPlayer> => {
  return getProvider().createPlayer(config)
}
