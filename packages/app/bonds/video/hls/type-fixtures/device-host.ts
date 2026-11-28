import { createPlayer } from '@molecule/app-video'
import type { PlayerConfig } from '@molecule/app-video/browser'

/**
 * Exercises the device factory with and without a browser host.
 * @param browserConfig - A browser config whose host must be rejected.
 */
export function openDeviceVideo(browserConfig: PlayerConfig): void {
  void createPlayer({ sources: [] })
  void createPlayer(browserConfig)
}
