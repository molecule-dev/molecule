import { createElement, type ReactElement } from 'react'

import { bond, require as requireBond } from '@molecule/app-bond'
import type { NativeSessionView } from '@molecule/app-bond/react-native'

import type { VideoOptions, VideoPlayer, VideoProviderFor } from './types.js'

export type * from './types.js'

/** Playback options for a device session whose view is mounted by React Native. */
export interface NativePlayerConfig extends VideoOptions {
  /** A DOM host is invalid, including on a config supplied through a variable. */
  container?: never
}

/** A device player factory and the React Native view that renders its session. */
export interface NativeVideoProvider<Session extends VideoPlayer = VideoPlayer>
  extends VideoProviderFor<NativePlayerConfig, Session>, NativeSessionView<Session> {}

/** The paired playback controls and view for one device session. */
export interface NativeVideoSession {
  /** Controls playback and owns session teardown. */
  readonly player: VideoPlayer
  /** Renders the same playback session. */
  readonly view: ReactElement
}

/** The registered factory for playback sessions and their mounted views. */
export interface NativeVideoBinding {
  /**
   * Creates a playback session and attaches its provider's view to it.
   * @param config - Device playback options.
   * @returns A device playback session and its view.
   */
  createPlayer(config: NativePlayerConfig): Promise<NativeVideoSession>
}

const BOND_TYPE = 'video-native'

/**
 * Register a device provider together with its React Native view.
 * @param provider - The factory and matching view for its session type.
 */
export function setProvider<Session extends VideoPlayer>(
  provider: NativeVideoProvider<Session>,
): void {
  const binding: NativeVideoBinding = {
    async createPlayer(config) {
      const player = await provider.createPlayer(config)
      return { player, view: createElement(provider.View, { session: player }) }
    },
  }
  bond(BOND_TYPE, binding)
}

/**
 * Get the registered device video binding.
 * @returns The factory for device sessions and their views.
 * @throws {Error} If no device provider has been registered.
 */
export function requireProvider(): NativeVideoBinding {
  return requireBond<NativeVideoBinding>(BOND_TYPE)
}

/**
 * Create a playback session through the registered device provider.
 * @param config - Device playback options.
 * @returns The device session and its view.
 */
export function createPlayer(config: NativePlayerConfig): Promise<NativeVideoSession> {
  return requireProvider().createPlayer(config)
}
