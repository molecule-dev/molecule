import { createVideoPlayer, isPictureInPictureSupported, type VideoView } from 'expo-video'
import { type ComponentProps, createElement, type ReactElement } from 'react'
import { Platform } from 'react-native'

import { t } from '@molecule/app-i18n'
import type {
  NativePlayerConfig,
  NativeVideoProvider,
  PlayerEvent,
  QualityLevel,
  TextTrack,
  VideoPlayer,
  VideoSource,
} from '@molecule/app-video/native'

import { type Presentation, VideoSurface } from './VideoSurface.js'

type ExpoSource = Parameters<typeof createVideoPlayer>[0]
type Handler = (data: unknown) => void

const surfaceProps = Symbol('Expo video surface props')

/** A device playback session created by the Expo video provider. */
export interface ExpoVideoPlayer extends VideoPlayer {
  /** Bindings for the view that renders this session. */
  readonly [surfaceProps]: ComponentProps<typeof VideoSurface>
}

/** Renders the Expo surface for the playback session created by this provider. */
function ExpoVideoView({ session }: { session: ExpoVideoPlayer }): ReactElement {
  return createElement(VideoSurface, session[surfaceProps])
}

/** Keeps MIME hints for adaptive streams whose URLs do not have file extensions. */
function expoSource(source: VideoSource | undefined): ExpoSource {
  if (!source) return null
  switch (source.type?.split(';')[0]?.trim().toLowerCase()) {
    case 'application/x-mpegurl':
    case 'application/vnd.apple.mpegurl':
      return { uri: source.src, contentType: 'hls' }
    case 'application/dash+xml':
      return { uri: source.src, contentType: 'dash' }
    default:
      return { uri: source.src }
  }
}

/** Returns a finite, nonnegative time for display and seeking. */
function seconds(time: number): number {
  return Number.isFinite(time) ? Math.max(0, time) : 0
}

/**
 * Creates a playback session for the Expo video view.
 * @param config - Sources and initial playback settings.
 * @returns The Expo playback session.
 */
export function createExpoVideoPlayer(config: NativePlayerConfig): ExpoVideoPlayer {
  const video = createVideoPlayer(null)
  const listeners = new Map<PlayerEvent, Set<Handler>>()
  const emit = (event: PlayerEvent, data: unknown = null): void => {
    listeners.get(event)?.forEach((handler) => handler(data))
  }
  let surface: VideoView | null = null
  let pip = false
  let destroyed = false
  let sources = config.sources
  let index = 0
  let generation = 0
  let loadingGeneration = 0
  let loadedGeneration = 0
  let queue = Promise.resolve()
  let error: Error | undefined
  let ended = false
  let playing = false
  let playRequested = Boolean(config.autoplay)
  let hasLoaded = false
  let presentation: Presentation = {
    poster: config.poster,
    fullscreen: false,
    controls:
      typeof config.controls === 'object'
        ? config.controls.enabled !== false
        : config.controls !== false,
  }
  const viewUpdates = new Set<() => void>()
  const present = (next: Partial<Presentation>): void => {
    presentation = { ...presentation, ...next }
    viewUpdates.forEach((update) => update())
  }

  video.loop = Boolean(config.loop)
  video.muted = Boolean(config.muted)
  video.volume = Math.max(0, Math.min(1, config.volume ?? 1))
  video.playbackRate = config.playbackRate ?? 1
  video.timeUpdateEventInterval = 0.1

  const getDuration = (): number => seconds(video.duration)
  const getCurrentTime = (): number => seconds(video.currentTime)
  const buffered = (): { start: number; end: number }[] => {
    const end = video.bufferedPosition
    return end > 0 ? [{ start: Math.min(getCurrentTime(), end), end }] : []
  }
  const updatePlaying = (next: boolean): void => {
    if (playing === next) return
    playing = next
    emit(next ? 'play' : 'pause')
  }
  const fail = (cause: unknown): void => {
    if (error) return
    if (index + 1 < sources.length) {
      replace(index + 1)
      return
    }
    playRequested = false
    updatePlaying(false)
    error = cause instanceof Error ? cause : new Error(String(cause))
    emit('error', error)
  }
  const replace = (nextIndex: number, time = 0): void => {
    const request = ++generation
    index = nextIndex
    error = undefined
    ended = false
    hasLoaded = true
    queue = queue.then(async () => {
      if (destroyed || request !== generation) return
      loadingGeneration = request
      try {
        await video.replaceAsync(expoSource(sources[nextIndex]))
        if (destroyed || request !== generation || error) return
        loadedGeneration = request
        if (time > 0) video.currentTime = time
        if (playRequested && sources[nextIndex]) video.play()
      } catch (cause) {
        if (!destroyed && request === generation) fail(cause)
      }
    })
  }
  const play = async (): Promise<void> => {
    if (destroyed || !sources[index]) return
    playRequested = true
    if (!hasLoaded || error) {
      replace(error ? 0 : index)
      return
    }
    if (ended) video.currentTime = 0
    ended = false
    // A queued replacement starts playback once the new source is installed.
    if (loadedGeneration === generation) video.play()
  }
  const pause = (): void => {
    playRequested = false
    video.pause()
    updatePlaying(false)
  }
  const seek = (time: number): void => {
    if (!Number.isFinite(time)) return
    const duration = getDuration()
    const to = duration > 0 ? Math.min(seconds(time), duration) : seconds(time)
    if (duration === 0 || to < duration) ended = false
    emit('seeking')
    video.currentTime = to
    emit('timeupdate')
    emit('seeked')
  }

  const subscriptions = [
    video.addListener('playingChange', ({ isPlaying }) => {
      if (loadingGeneration !== generation) return
      // Buffering can temporarily stop the SDK's clock while playback is still requested.
      if (!isPlaying && playRequested && video.status === 'loading') return
      updatePlaying(isPlaying)
    }),
    video.addListener('playToEnd', () => {
      if (loadingGeneration !== generation || video.loop || ended) return
      ended = true
      playRequested = false
      updatePlaying(false)
      emit('ended')
    }),
    video.addListener('timeUpdate', () => {
      if (loadingGeneration !== generation) return
      emit('timeupdate')
      emit('progress')
    }),
    video.addListener('sourceLoad', () => {
      if (loadingGeneration !== generation) return
      emit('loadedmetadata')
      emit('durationchange')
    }),
    video.addListener('videoTrackChange', () => {
      if (loadingGeneration === generation) emit('loadedmetadata')
    }),
    video.addListener('statusChange', ({ status, error: failure }) => {
      if (loadingGeneration !== generation) return
      if (status === 'error') fail(new Error(failure?.message ?? 'Expo video playback failed.'))
      if (status === 'loading') emit('waiting')
      if (status === 'readyToPlay') emit('canplay')
    }),
    video.addListener('mutedChange', () => emit('volumechange')),
    video.addListener('volumeChange', () => emit('volumechange')),
    video.addListener('playbackRateChange', () => emit('ratechange')),
  ]

  const quality = (source: VideoSource, id: number): QualityLevel => ({
    id,
    label:
      source.label ||
      source.resolution ||
      t('video.source.label', { number: id + 1 }, { defaultValue: 'Source {{number}}' }),
    bitrate: source.bitrate,
  })
  const textTrack = (track: { language: string; label: string }): TextTrack => ({
    kind: 'subtitles',
    language: track.language,
    label: track.label,
    src: sources[index]?.src ?? '',
  })
  const mountedView = (): VideoView => {
    if (surface) return surface
    throw new Error('Mount the video view before changing its presentation.')
  }
  const setFullscreen = (next: boolean): void => {
    if (presentation.fullscreen === next) return
    present({ fullscreen: next })
    emit('fullscreenchange')
  }
  const enterFullscreen = async (): Promise<void> => {
    setFullscreen(true)
  }
  const exitFullscreen = async (): Promise<void> => {
    setFullscreen(false)
  }
  const enterPip = async (): Promise<void> => mountedView().startPictureInPicture()
  const exitPip = async (): Promise<void> => mountedView().stopPictureInPicture()
  const props: ComponentProps<typeof VideoSurface> = {
    bindings: {
      player: video,
      ref: (view) => {
        surface = view
      },
      surfaceType: 'textureView',
      allowsFullscreen: false,
      allowsPictureInPicture: Boolean(
        typeof config.controls === 'object' && config.controls.pip && isPictureInPictureSupported(),
      ),
      onFirstFrameRender: () => {
        if (destroyed || loadingGeneration !== generation) return
        if (presentation.poster) present({ poster: undefined })
        emit('loadeddata')
      },
      onPictureInPictureStart: () => {
        pip = true
        emit('enterpictureinpicture')
      },
      onPictureInPictureStop: () => {
        pip = false
        emit('leavepictureinpicture')
      },
    },
    subscribe: (update) => {
      viewUpdates.add(update)
      return () => {
        viewUpdates.delete(update)
      }
    },
    snapshot: () => presentation,
    closeFullscreen: () => setFullscreen(false),
  }

  const seekTime = typeof config.controls === 'object' ? (config.controls.seekTime ?? 10) : 10
  if (sources.length && (config.preload !== 'none' || playRequested)) replace(0)

  return {
    [surfaceProps]: props,
    play,
    pause,
    togglePlay: () => {
      if (playRequested || playing) pause()
      else void play()
    },
    stop: () => {
      pause()
      seek(0)
    },
    seek,
    seekForward: (distance = seekTime) => seek(getCurrentTime() + distance),
    seekBackward: (distance = seekTime) => seek(getCurrentTime() - distance),
    getCurrentTime,
    getDuration,
    getBuffered: buffered,
    setVolume: (volume) => {
      video.volume = Math.max(0, Math.min(1, volume))
    },
    getVolume: () => video.volume,
    mute: () => {
      video.muted = true
    },
    unmute: () => {
      video.muted = false
    },
    toggleMute: () => {
      video.muted = !video.muted
    },
    isMuted: () => video.muted,
    setPlaybackRate: (rate) => {
      video.playbackRate = rate
    },
    getPlaybackRate: () => video.playbackRate,
    getQualityLevels: () => sources.map(quality),
    setQuality: (level) => {
      const id = typeof level === 'object' ? level.id : level
      const nextIndex =
        typeof id === 'number' ? id : sources.findIndex((source) => source.label === id)
      if (nextIndex === index || !sources[nextIndex]) return
      replace(nextIndex, getCurrentTime())
      emit('qualitychange', { quality: quality(sources[nextIndex], nextIndex) })
    },
    getQuality: () => (sources[index] ? quality(sources[index], index) : undefined),
    enterFullscreen,
    exitFullscreen,
    toggleFullscreen: () => (presentation.fullscreen ? exitFullscreen() : enterFullscreen()),
    isFullscreen: () => presentation.fullscreen,
    enterPip,
    exitPip,
    togglePip: () => (pip ? exitPip() : enterPip()),
    isPip: () => pip,
    load: (next, nextPoster) => {
      sources = next
      present({ poster: nextPoster })
      replace(0)
    },
    getSource: () => sources[index],
    getState: () => {
      const size = (video.videoTrack ?? video.availableVideoTracks[0])?.size
      return {
        currentTime: getCurrentTime(),
        duration: getDuration(),
        aspectRatio:
          size && size.width > 0 && size.height > 0 ? size.width / size.height : undefined,
        buffered: buffered(),
        playing,
        paused: !playing,
        ended,
        seeking: false,
        waiting: video.status === 'loading',
        muted: video.muted,
        volume: video.volume,
        playbackRate: video.playbackRate,
        fullscreen: presentation.fullscreen,
        pip,
        quality: sources[index] ? quality(sources[index], index) : undefined,
        error,
      }
    },
    on: (event, handler) => {
      let handlers = listeners.get(event)
      if (!handlers) {
        handlers = new Set()
        listeners.set(event, handlers)
      }
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },
    off: (event, handler) => {
      listeners.get(event)?.delete(handler)
    },
    getTextTracks: () => video.availableSubtitleTracks.map(textTrack),
    setTextTrack: (language) => {
      video.subtitleTrack =
        video.availableSubtitleTracks.find((track) => track.language === language) ?? null
    },
    getActiveTextTrack: () => (video.subtitleTrack ? textTrack(video.subtitleTrack) : undefined),
    showControls: () => present({ controls: true }),
    hideControls: () => present({ controls: false }),
    getInstance: () => video,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      subscriptions.forEach((subscription) => subscription.remove())
      listeners.clear()
      viewUpdates.clear()
      video.release()
    },
  }
}

/** The Expo provider for the video playback bond. */
export const provider: NativeVideoProvider<ExpoVideoPlayer> = {
  createPlayer: createExpoVideoPlayer,
  View: ExpoVideoView,
  getName: () => 'expo-video',
  isLoaded: () => true,
  getSupportedFormats: () => [
    'video/mp4',
    'application/x-mpegurl',
    ...(Platform.OS === 'android' ? ['application/dash+xml'] : []),
  ],
  supportsHls: () => true,
  supportsDash: () => Platform.OS === 'android',
}
