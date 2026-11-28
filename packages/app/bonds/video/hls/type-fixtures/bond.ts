import { setProvider } from '@molecule/app-video'
import { provider } from '@molecule/app-video-hls'

/** Reproduces the generated bond setup for hls.js. */
export function setupVideoHls(): void {
  setProvider(provider)
}
