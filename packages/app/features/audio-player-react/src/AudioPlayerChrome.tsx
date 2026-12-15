import type { JSX, ReactElement, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box, RangeField, Text } from '@molecule/app-ui-react/elements'

import type { AudioPlayerProps } from './AudioPlayer.js'

/** Props for {@link AudioPlayerHeader}. */
export interface AudioPlayerHeaderProps {
  /** Header content (title and subtitle). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AudioPlayerTitle}. */
export interface AudioPlayerTitleProps {
  /** Track title content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AudioPlayerSubtitle}. */
export interface AudioPlayerSubtitleProps {
  /** Track subtitle / artist content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AudioPlayerVisualizer}. */
export interface AudioPlayerVisualizerProps {
  /** Waveform / visualizer content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props for {@link AudioPlayerControls}. */
export interface AudioPlayerControlsProps {
  /** Playback controls content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/**
 * Header stack holding title and subtitle for a composed {@link AudioPlayer}.
 * @param props - Component props (see {@link AudioPlayerHeaderProps}).
 */
export function AudioPlayerHeader({
  children,
  className,
  dataMolId,
}: AudioPlayerHeaderProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="header" className={cm.cn(cm.stack(0), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Title text for a composed {@link AudioPlayer}.
 * @param props - Component props (see {@link AudioPlayerTitleProps}).
 */
export function AudioPlayerTitle({
  children,
  className,
  dataMolId,
}: AudioPlayerTitleProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Subtitle / artist text for a composed {@link AudioPlayer}.
 * @param props - Component props (see {@link AudioPlayerSubtitleProps}).
 */
export function AudioPlayerSubtitle({
  children,
  className,
  dataMolId,
}: AudioPlayerSubtitleProps): ReactElement {
  const cm = getClassMap()
  return (
    <Text as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Visualizer / waveform container for a composed {@link AudioPlayer}.
 * @param props - Component props (see {@link AudioPlayerVisualizerProps}).
 */
export function AudioPlayerVisualizer({
  children,
  className,
  dataMolId,
}: AudioPlayerVisualizerProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.w('full'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Playback controls row for a composed {@link AudioPlayer}.
 * @param props - Component props (see {@link AudioPlayerControlsProps}).
 */
export function AudioPlayerControls({
  children,
  className,
  dataMolId,
}: AudioPlayerControlsProps): ReactElement {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

interface AudioPlayerChromeProps extends Pick<
  AudioPlayerProps,
  'title' | 'subtitle' | 'visualizer' | 'children' | 'className' | 'captionsLang'
> {
  media?: ReactNode
  showControls?: boolean
  caption?: string
  playing: boolean
  muted: boolean
  duration: number
  current: number
  toggle: () => void
  seek: (seconds: number) => void
  toggleMute: () => void
}

/** Formats playback time as minutes and zero-padded seconds. */
function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

/** Draws the audio controls and slots with the same UI kit on web and native. */
export function AudioPlayerChrome({
  title: titleProp,
  subtitle: subtitleProp,
  visualizer,
  children,
  className,
  media,
  showControls = true,
  caption,
  captionsLang,
  playing,
  muted,
  duration,
  current,
  toggle,
  seek,
  toggleMute,
}: AudioPlayerChromeProps): JSX.Element {
  const title = slot(titleProp)
  const subtitle = slot(subtitleProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box as="div" className={cm.cn(cm.stack(2), cm.sp('p', 3), className)}>
      {media}
      {(title || subtitle) && (
        <Box as="header" className={cm.stack(0)}>
          {title && (
            <Text as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
              {title}
            </Text>
          )}
          {subtitle && (
            <Text as="span" className={cm.textSize('xs')}>
              {subtitle}
            </Text>
          )}
        </Box>
      )}
      {visualizer}
      {showControls && (
        <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
          <Button
            variant="ghost"
            size="sm"
            onClick={toggle}
            data-mol-id="audio-player-toggle"
            aria-label={
              playing
                ? t('audio.pause', {}, { defaultValue: 'Pause' })
                : t('audio.play', {}, { defaultValue: 'Play' })
            }
          >
            <Text as="span" aria-hidden>
              {playing ? '⏸' : '▶'}
            </Text>
          </Button>
          <Text as="span" className={cm.textSize('xs')} style={{ minWidth: 64 }}>
            {formatTime(current)} / {formatTime(duration)}
          </Text>
          <RangeField
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={current}
            onValueChange={seek}
            aria-label={t('audio.seek', {}, { defaultValue: 'Seek' })}
            data-mol-id="audio-player-seek"
            className={cm.flex1}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleMute}
            data-mol-id="audio-player-mute"
            aria-label={
              muted
                ? t('audio.unmute', {}, { defaultValue: 'Unmute' })
                : t('audio.mute', {}, { defaultValue: 'Mute' })
            }
          >
            <Text as="span" aria-hidden>
              {muted ? '🔇' : '🔊'}
            </Text>
          </Button>
        </Box>
      )}
      {caption !== undefined && (
        <Text
          as="p"
          aria-live="polite"
          data-mol-id="audio-player-captions"
          lang={captionsLang}
          className={cm.textSize('sm')}
          webStyle={{ minHeight: '1.5em', whiteSpace: 'pre-line' }}
        >
          {caption}
        </Text>
      )}
      {children}
    </Box>
  )
}
