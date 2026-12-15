import { type ReactElement, useEffect, useRef, useState } from 'react'
import { Modal, StatusBar } from 'react-native'

import { getLogger } from '@molecule/app-logger'
import { useTranslation } from '@molecule/app-react'
import { useEffectEvent } from '@molecule/app-react/render'
import type { BoxStyle } from '@molecule/app-ui'
import { Box, Image } from '@molecule/app-ui-react/elements'
import { activeWebVttText, loadWebVtt, type WebVttCue } from '@molecule/app-utilities'
import {
  type NativeVideoBinding,
  type PlayerState,
  requireProvider,
  type VideoPlayer as Playback,
} from '@molecule/app-video/native'

import type { VideoPlayerProps } from './types.js'
import { VideoPlayerChrome } from './VideoPlayerChrome.js'

export type { VideoPlayerProps } from './types.js'

interface Session {
  src: string
  provider: NativeVideoBinding
  player: Playback
  view: ReactElement
  state: PlayerState
  hasFrame: boolean
}

/** Reads the visible cues from a WebVTT track for the current playback position. */
function useCaption(url: string | undefined, current: number): string {
  const [loaded, setLoaded] = useState<{ url: string; cues: WebVttCue[] } | null>(null)
  useEffect(() => {
    if (!url) return
    const request = new AbortController()
    void loadWebVtt(url, request.signal)
      .then((cues) => {
        if (!request.signal.aborted) setLoaded({ url, cues })
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) getLogger().warn('Could not load video captions.', { error })
      })
    return () => request.abort()
  }, [url])
  return loaded && loaded.url === url ? activeWebVttText(loaded.cues, current) : ''
}

/**
 * Plays a video on React Native with the bonded provider and the shared chrome.
 * @param props - The same VideoPlayer props as on the web.
 * @returns The device video player.
 */
export function VideoPlayer({
  src,
  poster,
  captionsSrc,
  captionsLang = 'en',
  autoPlay,
  defaultMuted,
  onPlay,
  onPause,
  onEnded,
  className,
  children,
}: VideoPlayerProps): ReactElement {
  const { t } = useTranslation()
  let provider: NativeVideoBinding
  try {
    provider = requireProvider()
  } catch (cause) {
    throw new Error(
      t(
        'video.error.missingProvider',
        {},
        {
          defaultValue:
            'Bond a video provider in setupProviders() before rendering VideoPlayer. For Expo, use @molecule/app-video-expo with setProvider from @molecule/app-video.',
        },
      ),
      { cause },
    )
  }

  const [session, setSession] = useState<Session | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [failure, setFailure] = useState<{
    src: string
    provider: NativeVideoBinding
    error: Error
  }>()
  const muted = useRef(Boolean(defaultMuted || autoPlay))
  const autoStarted = useRef<Playback | null>(null)
  const active = session?.src === src && session.provider === provider ? session : null
  const current = active?.state.currentTime ?? 0
  const caption = useCaption(captionsSrc, current)
  const notifyPlay = useEffectEvent(() => onPlay?.())
  const notifyPause = useEffectEvent(() => onPause?.())
  const notifyEnded = useEffectEvent(() => onEnded?.())
  useEffect(() => {
    if (!src) return
    let mounted = true
    let player: Playback | undefined
    let detach: (() => void)[] = []

    /** Creates and subscribes to the player for the current source. */
    async function setup(): Promise<void> {
      const { player: instance, view } = await provider.createPlayer({
        sources: [{ src }],
        controls: false,
        muted: muted.current,
      })
      if (!mounted) {
        instance.destroy()
        return
      }
      player = instance
      let hasFrame = false
      const sync = (): void => {
        if (!mounted) return
        const state = instance.getState()
        muted.current = state.muted
        setSession({ src, provider, player: instance, view, state, hasFrame })
      }
      detach = [
        instance.on('play', () => {
          sync()
          if (mounted) notifyPlay()
        }),
        instance.on('pause', () => {
          sync()
          if (mounted) notifyPause()
        }),
        instance.on('ended', () => {
          sync()
          if (mounted) notifyEnded()
        }),
        instance.on('timeupdate', sync),
        instance.on('loadedmetadata', sync),
        instance.on('durationchange', sync),
        instance.on('canplay', sync),
        instance.on('volumechange', sync),
        instance.on('loadeddata', () => {
          hasFrame = true
          sync()
        }),
        instance.on('error', (error) => getLogger().warn('Video playback failed.', { error })),
      ]
      sync()
    }
    void setup().catch((error: unknown) => {
      if (!mounted) return
      detach.forEach((unsubscribe) => unsubscribe())
      detach = []
      player?.destroy()
      player = undefined
      setFailure({
        src,
        provider,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    })
    return () => {
      mounted = false
      detach.forEach((unsubscribe) => unsubscribe())
      player?.destroy()
    }
  }, [provider, src])

  useEffect(() => {
    const player = active?.player
    if (!autoPlay || !player || player === autoStarted.current) return
    autoStarted.current = player
    void player
      .play()
      .catch((error: unknown) => getLogger().warn('Video autoplay failed.', { error }))
  }, [autoPlay, active?.player])

  if (failure?.src === src && failure.provider === provider) throw failure.error

  const size: BoxStyle = { width: '100%', aspectRatio: active?.state.aspectRatio ?? 16 / 9 }
  const chrome = (
    <VideoPlayerChrome
      className={className}
      fullscreen={fullscreen || undefined}
      captionsLang={captionsLang}
      caption={caption}
      current={current}
      duration={active?.state.duration ?? 0}
      playing={active?.state.playing ?? Boolean(src && autoPlay)}
      muted={active?.state.muted ?? muted.current}
      media={
        <Box as="div" style={fullscreen ? { flex: 1 } : size}>
          {active?.view}
          {poster && !active?.hasFrame && (
            <Image
              src={poster}
              alt=""
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                pointerEvents: 'none',
              }}
            />
          )}
        </Box>
      }
      toggle={() => {
        if (!active) return
        autoStarted.current = active.player
        active.player.togglePlay()
      }}
      seek={(time) => active?.player.seek(time)}
      toggleMute={() => active?.player.toggleMute()}
      toggleFullscreen={() => setFullscreen(!fullscreen)}
    >
      {children}
    </VideoPlayerChrome>
  )
  if (!fullscreen) return chrome
  // Present exactly one view for this player. Keeping the chrome inside the
  // modal preserves its WebVTT captions and exposes a way back on both devices.
  return (
    <>
      <Box as="div" style={size} />
      <Modal
        visible
        onRequestClose={() => setFullscreen(false)}
        statusBarTranslucent
        navigationBarTranslucent
      >
        <StatusBar hidden />
        {chrome}
      </Modal>
    </>
  )
}
