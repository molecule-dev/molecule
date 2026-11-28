import { expect, it } from 'vitest'

import { createNativePlayer } from '../player.js'

it('preserves text tracks and replaces the active source and quality list', () => {
  const player = createNativePlayer({
    container: document.createElement('div'),
    sources: [{ src: 'old.mp4', label: '480p' }],
    tracks: [{ src: 'captions.vtt', language: 'fr', kind: 'captions', label: 'Français' }],
  })
  const video = player.getVideoElement()
  const track = video.querySelector('track')
  const choose = player.getQualityLevels()[0]
  expect(track?.getAttribute('srclang')).toBe('fr')
  player.setQuality(choose)
  expect(video.getAttribute('src')).toBe('old.mp4')
  const next = { src: 'new.mp4', label: '720p' }
  player.load([next])
  expect(video.getAttribute('src')).toBeNull()
  expect(video.querySelector('track')).toBe(track)
  expect(video.querySelector('source')?.getAttribute('src')).toBe('new.mp4')
  expect(player.getSource()).toEqual(next)
  expect(player.getQuality()).toMatchObject({ id: 0, label: '720p' })
  player.destroy()
})

it('reports a missing browser mount at creation', () => {
  expect(() => createNativePlayer({ sources: [], container: 'missing-host' })).toThrowError(
    'Browser video playback requires a container element or an existing element ID.',
  )
})
