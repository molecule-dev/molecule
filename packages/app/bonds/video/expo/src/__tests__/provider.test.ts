import { EventEmitter } from 'node:events'

import { expect, it, vi } from 'vitest'

import { createPlayer, setProvider } from '@molecule/app-video/native'

import { createExpoVideoPlayer, provider } from '../index.js'

const sdk = vi.hoisted(() => ({
  createVideoPlayer: vi.fn(),
  os: { OS: 'ios' },
}))

vi.mock('expo-video', () => ({
  createVideoPlayer: sdk.createVideoPlayer,
  isPictureInPictureSupported: () => false,
  VideoView: () => null,
}))
vi.mock('react-native', () => ({ Platform: sdk.os }))

function expoPlayer() {
  const events = new EventEmitter()
  const remove = vi.fn()
  const player = {
    status: 'readyToPlay',
    loop: false,
    muted: false,
    volume: 1,
    playbackRate: 1,
    currentTime: 0,
    duration: 80,
    bufferedPosition: 30,
    timeUpdateEventInterval: 0,
    availableSubtitleTracks: [{ id: 'a', language: 'fr', label: 'Français' }],
    subtitleTrack: null,
    availableVideoTracks: [{ size: { width: 640, height: 480 } }],
    addListener: (event: string, callback: (value: unknown) => void) => {
      events.on(event, callback)
      return {
        remove: () => {
          remove(event)
          events.off(event, callback)
        },
      }
    },
    replaceAsync: vi.fn(async (_source: unknown) => {
      player.currentTime = 0
    }),
    play: vi.fn(() => {
      events.emit('playingChange', { isPlaying: true })
    }),
    pause: vi.fn(() => {
      events.emit('playingChange', { isPlaying: false })
    }),
    release: vi.fn(),
  }
  sdk.createVideoPlayer.mockReset().mockReturnValue(player)
  return { player, events, remove }
}

it('wires through the video bond, passes native HLS hints, and applies initial settings', async () => {
  const { player: native } = expoPlayer()
  setProvider(provider)
  const { player, view } = await createPlayer({
    sources: [{ src: 'https://example.test/stream', type: 'Application/X-MpegURL' }],
    controls: false,
    muted: true,
    autoplay: true,
    loop: true,
    volume: 0.4,
    playbackRate: 1.25,
  })
  await vi.waitFor(() => expect(native.play).toHaveBeenCalledOnce())
  expect(sdk.createVideoPlayer).toHaveBeenCalledExactlyOnceWith(null)
  expect(native.replaceAsync).toHaveBeenCalledExactlyOnceWith({
    uri: 'https://example.test/stream',
    contentType: 'hls',
  })
  expect(native).toMatchObject({
    muted: true,
    loop: true,
    volume: 0.4,
    playbackRate: 1.25,
    timeUpdateEventInterval: 0.1,
  })
  expect(player.getState()).toMatchObject({ playing: true, aspectRatio: 4 / 3, duration: 80 })
  expect(view.type).toBe(provider.View)
  expect(view.props).toEqual({ session: player })
  player.destroy()
})

it('seeks, reports buffer and playback events, and rewinds after one end event', async () => {
  const { player: native, events } = expoPlayer()
  const player = createExpoVideoPlayer({ sources: [{ src: 'clip.mp4' }] })
  const play = vi.fn()
  const pause = vi.fn()
  const end = vi.fn()
  const progress = vi.fn()
  player.on('play', play)
  player.on('pause', pause)
  player.on('ended', end)
  player.on('timeupdate', progress)
  await vi.waitFor(() => expect(native.replaceAsync).toHaveBeenCalledOnce())
  await player.play()
  player.seek(12.5)
  expect(native.currentTime).toBe(12.5)
  expect(player.getBuffered()).toEqual([{ start: 12.5, end: 30 }])
  expect(progress).toHaveBeenCalledOnce()
  expect(play).toHaveBeenCalledOnce()
  player.setVolume(0.7)
  player.toggleMute()
  expect(player.getVolume()).toBe(0.7)
  expect(player.isMuted()).toBe(true)
  events.emit('playToEnd')
  events.emit('playToEnd')
  expect(pause).toHaveBeenCalledOnce()
  expect(end).toHaveBeenCalledOnce()
  expect(pause).toHaveBeenCalledBefore(end)
  expect(player.getState().ended).toBe(true)
  await player.play()
  expect(native.currentTime).toBe(0)
  expect(player.getState().ended).toBe(false)
  player.destroy()
})

it('falls back after a native error and reports the final diagnostic once', async () => {
  const { player: native, events } = expoPlayer()
  const player = createExpoVideoPlayer({ sources: [{ src: 'first.mp4' }, { src: 'second.mp4' }] })
  const error = vi.fn()
  player.on('error', error)
  await vi.waitFor(() => expect(native.replaceAsync).toHaveBeenCalledOnce())
  events.emit('statusChange', { status: 'error', error: { message: 'first unavailable' } })
  await vi.waitFor(() => expect(native.replaceAsync).toHaveBeenCalledTimes(2))
  expect(native.replaceAsync).toHaveBeenLastCalledWith({ uri: 'second.mp4' })
  expect(player.getSource()).toEqual({ src: 'second.mp4' })
  expect(error).not.toHaveBeenCalled()
  events.emit('statusChange', { status: 'error', error: { message: 'second unavailable' } })
  expect(error).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'second unavailable' }),
  )
  player.destroy()
})

it('restores time and playback for a quality switch and resets the list for a different source', async () => {
  const { player: native } = expoPlayer()
  const player = createExpoVideoPlayer({
    autoplay: true,
    sources: [
      { src: '480.mp4', label: '480p' },
      { src: '720.mp4', label: '720p' },
    ],
  })
  await vi.waitFor(() => expect(native.play).toHaveBeenCalledOnce())
  player.seek(22)
  player.setQuality(player.getQualityLevels()[1])
  await vi.waitFor(() => expect(native.play).toHaveBeenCalledTimes(2))
  expect(player.getQuality()).toMatchObject({ label: '720p' })
  expect(native.currentTime).toBe(22)
  player.load([{ src: 'new.mp4' }])
  await vi.waitFor(() => expect(native.play).toHaveBeenCalledTimes(3))
  expect(native.currentTime).toBe(0)
  expect(player.getQualityLevels()).toHaveLength(1)
  expect(player.getSource()).toEqual({ src: 'new.mp4' })
  player.destroy()
})

it('releases a queued replacement once and detaches SDK listeners', async () => {
  const { player: native, events, remove } = expoPlayer()
  let complete: () => void = () => undefined
  native.replaceAsync.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve
      }),
  )
  const player = createExpoVideoPlayer({ autoplay: true, sources: [{ src: 'clip.mp4' }] })
  const progress = vi.fn()
  player.on('timeupdate', progress)
  await vi.waitFor(() => expect(native.replaceAsync).toHaveBeenCalledOnce())
  player.load([{ src: 'next.mp4' }])
  player.destroy()
  player.destroy()
  complete()
  await Promise.resolve()
  await Promise.resolve()
  events.emit('timeUpdate')
  expect(remove).toHaveBeenCalledTimes(9)
  expect(native.release).toHaveBeenCalledOnce()
  expect(native.replaceAsync).toHaveBeenCalledOnce()
  expect(native.play).not.toHaveBeenCalled()
  expect(progress).not.toHaveBeenCalled()
})

it('opens and closes fullscreen without relying on the unsupported Android Expo exit method', async () => {
  expoPlayer()
  const player = createExpoVideoPlayer({ sources: [] })
  const changed = vi.fn()
  player.on('fullscreenchange', changed)
  await player.enterFullscreen()
  expect(player.isFullscreen()).toBe(true)
  await player.toggleFullscreen()
  expect(player.isFullscreen()).toBe(false)
  expect(changed).toHaveBeenCalledTimes(2)
  player.destroy()
})
