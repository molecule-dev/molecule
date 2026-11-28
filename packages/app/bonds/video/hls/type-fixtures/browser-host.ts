import { createPlayer } from '@molecule/app-video'
import { provider } from '@molecule/app-video-hls'

/** Exercises the supported browser hosts and the two invalid host values. */
export async function openBrowserVideo(): Promise<void> {
  const host = document.createElement('div')
  const player = await createPlayer({ container: host, sources: [] })
  player.getVideoElement()
  player.getContainer()
  player.screenshot()
  await provider.createPlayer({ container: 'video', sources: [] })
  await provider.createPlayer({ sources: [] })
  await createPlayer({ container: {}, sources: [] })
}
