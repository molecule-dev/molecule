/**
 * Audio recording provider wiring.
 *
 * @module
 */

import { bond, get, isBonded } from '@molecule/app-bond'

import type { RecordingProvider } from './types.js'

const CATEGORY = 'audio-recording'

/**
 * Bonds the recording provider used by the app.
 *
 * @param provider - The recording provider.
 */
export function setProvider(provider: RecordingProvider): void {
  bond(CATEGORY, provider)
}

/**
 * Reads the current audio recording provider.
 *
 * @returns The provider, or null when one has yet to be bonded.
 */
export function getProvider(): RecordingProvider | null {
  return get<RecordingProvider>(CATEGORY) ?? null
}

/**
 * Checks whether the app has bonded an audio recording provider.
 *
 * @returns Whether a recording provider is available.
 */
export function hasProvider(): boolean {
  return isBonded(CATEGORY)
}
