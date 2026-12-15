import {
  type ComponentPropsWithRef,
  createElement,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from 'react'

import { useTranslation } from '@molecule/app-react'
import { watchBrowserCaptions } from '@molecule/app-video'

import type { VideoPlayerProps } from './types.js'
import { VideoPlayerChrome } from './VideoPlayerChrome.js'

export type { VideoPlayerProps } from './types.js'

/**
 * HTML5 video player with custom chrome — play/pause, scrub bar,
 * elapsed/total time, mute, fullscreen. Native controls are hidden so
 * the bar styles match the rest of the app (via ClassMap). The `<video>`
 * always carries a captions `<track>` (the `captionsSrc`/`captionsLang`
 * WebVTT file, named through `captionsLabel`).
 * @param props - Component props (see {@link VideoPlayerProps}).
 */
export function VideoPlayer({
  src,
  poster,
  captionsSrc,
  captionsLang = 'en',
  captionsLabel,
  autoPlay,
  defaultMuted,
  onPlay,
  onPause,
  onEnded,
  className,
  children,
}: VideoPlayerProps): ReactElement {
  const { t } = useTranslation()
  // The captions track renders on every <video> (a media element needs a
  // captions <track> for keyboard and screen-reader users); without a
  // `captionsSrc` it is a captions track with no source yet.
  const captionsText = captionsLabel ?? t('video.captions', {}, { defaultValue: 'Captions' })
  const ref = useRef<HTMLVideoElement>(null)
  const trackRef = useRef<HTMLTrackElement>(null)
  const [caption, setCaption] = useState('')
  useEffect(() => {
    setCaption('')
    const video = ref.current
    const track = trackRef.current
    if (!video || !track || !captionsSrc) return
    return watchBrowserCaptions(video, track, setCaption)
  }, [captionsSrc, src])
  const [playing, setPlaying] = useState(!!autoPlay)
  const [muted, setMuted] = useState(!!defaultMuted || !!autoPlay)
  const [duration, setDuration] = useState(0)
  const [current, setCurrent] = useState(0)

  useEffect(() => {
    const video = ref.current
    if (!video) return
    const v = video
    /** Updates current-time state on each timeupdate event. */
    function onTime(): void {
      setCurrent(v.currentTime)
    }
    /** Stores video duration once metadata is loaded. */
    function onMeta(): void {
      setDuration(v.duration)
    }
    /** Syncs playing state and calls the onPlay callback. */
    function onP(): void {
      setPlaying(true)
      onPlay?.()
    }
    /** Syncs playing state and calls the onPause callback. */
    function onPa(): void {
      setPlaying(false)
      onPause?.()
    }
    /** Syncs playing state and calls the onEnded callback. */
    function onE(): void {
      setPlaying(false)
      onEnded?.()
    }
    v.addEventListener('timeupdate', onTime)
    v.addEventListener('loadedmetadata', onMeta)
    v.addEventListener('play', onP)
    v.addEventListener('pause', onPa)
    v.addEventListener('ended', onE)
    return () => {
      v.removeEventListener('timeupdate', onTime)
      v.removeEventListener('loadedmetadata', onMeta)
      v.removeEventListener('play', onP)
      v.removeEventListener('pause', onPa)
      v.removeEventListener('ended', onE)
    }
  }, [onPlay, onPause, onEnded])

  /** Toggles play/pause on the video element. */
  function toggle(): void {
    const v = ref.current
    if (!v) return
    if (v.paused) void v.play()
    else v.pause()
  }
  /**
   * Seeks the video to the given time in seconds.
   * @param s
   */
  function seek(s: number): void {
    const v = ref.current
    if (!v) return
    v.currentTime = s
  }
  /** Toggles the muted state of the video element. */
  function toggleMute(): void {
    const v = ref.current
    if (!v) return
    v.muted = !v.muted
    setMuted(v.muted)
  }
  /** Requests or exits fullscreen for the video element. */
  function toggleFullscreen(): void {
    const v = ref.current
    if (!v) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else void v.requestFullscreen?.()
  }

  // This browser entry owns the media tags. Omitting an empty track URL
  // prevents the browser from requesting the page itself as a caption file.
  const media = createElement(
    'video',
    {
      ref,
      src,
      poster,
      autoPlay,
      muted,
      style: { display: 'block', width: '100%', height: 'auto' },
    } satisfies ComponentPropsWithRef<'video'>,
    createElement('track', {
      ref: trackRef,
      kind: 'captions',
      src: captionsSrc || undefined,
      srcLang: captionsLang,
      label: captionsText,
      default: true,
    } satisfies ComponentPropsWithRef<'track'>),
  )

  return (
    <VideoPlayerChrome
      media={media}
      caption={captionsSrc ? caption : undefined}
      captionsLang={captionsLang}
      className={className}
      playing={playing}
      muted={muted}
      duration={duration}
      current={current}
      toggle={toggle}
      seek={seek}
      toggleMute={toggleMute}
      toggleFullscreen={toggleFullscreen}
    >
      {children}
    </VideoPlayerChrome>
  )
}
