// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { VideoPlayer } from '../index.js'

beforeEach(() => setClassMap(classMap))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('keeps the HTML video, its callbacks, seek, mute and video fullscreen', () => {
  const onPlay = vi.fn()
  const onPause = vi.fn()
  const onEnded = vi.fn()
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  const { container } = render(
    <VideoPlayer
      src="clip.mp4"
      poster="poster.jpg"
      onPlay={onPlay}
      onPause={onPause}
      onEnded={onEnded}
    />,
  )
  const video = container.querySelector('video')
  if (!video) throw new Error('Expected an HTML video')
  const fullscreen = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(video, 'requestFullscreen', { value: fullscreen })
  Object.defineProperty(video, 'duration', { value: 90 })
  Object.defineProperty(video, 'paused', { get: () => play.mock.calls.length === 0 })
  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
  expect(play).toHaveBeenCalledOnce()
  fireEvent.play(video)
  expect(onPlay).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  expect(pause).toHaveBeenCalledOnce()
  fireEvent.pause(video)
  expect(onPause).toHaveBeenCalledOnce()
  fireEvent.loadedMetadata(video)
  fireEvent.change(screen.getByRole('slider', { name: 'Seek' }), { target: { value: '35.5' } })
  expect(video.currentTime).toBe(35.5)
  fireEvent.timeUpdate(video)
  expect(screen.getByText('0:35 / 1:30')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'Mute' }))
  expect(video.muted).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
  expect(fullscreen).toHaveBeenCalledOnce()
  fireEvent.ended(video)
  expect(onEnded).toHaveBeenCalledOnce()
  expect(video.getAttribute('poster')).toBe('poster.jpg')
})

it('shows language-tagged browser cues and lets the media element paint them in fullscreen', () => {
  const track = Object.assign(new EventTarget(), {
    mode: 'showing',
    activeCues: [{ text: 'Bonjour' }],
  })
  Object.defineProperty(HTMLTrackElement.prototype, 'track', { configurable: true, value: track })
  try {
    const { container, unmount } = render(
      <VideoPlayer
        src="clip.mp4"
        captionsSrc="clip.vtt"
        captionsLang="fr"
        captionsLabel="French"
      />,
    )
    const video = container.querySelector('video')
    if (!video) throw new Error('Expected an HTML video')
    expect(container.querySelector('track')?.getAttribute('label')).toBe('French')
    expect(screen.getByText('Bonjour').getAttribute('lang')).toBe('fr')
    expect(track.mode).toBe('hidden')
    fireEvent(video, new Event('webkitbeginfullscreen'))
    expect(track.mode).toBe('showing')
    fireEvent(video, new Event('webkitendfullscreen'))
    expect(track.mode).toBe('hidden')
    track.activeCues = []
    act(() => {
      track.dispatchEvent(new Event('cuechange'))
    })
    expect(screen.queryByText('Bonjour')).toBeNull()
    unmount()
    expect(track.mode).toBe('showing')
  } finally {
    Reflect.deleteProperty(HTMLTrackElement.prototype, 'track')
  }
})
