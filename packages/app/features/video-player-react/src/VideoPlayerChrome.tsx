import type { ReactElement, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box, RangeField, Text } from '@molecule/app-ui-react/elements'

import type { VideoPlayerProps } from './types.js'

interface ChromeProps extends Pick<VideoPlayerProps, 'className' | 'captionsLang' | 'children'> {
  media: ReactNode
  caption?: string
  fullscreen?: boolean
  playing: boolean
  muted: boolean
  duration: number
  current: number
  toggle: () => void
  seek: (seconds: number) => void
  toggleMute: () => void
  toggleFullscreen: () => void
}

/** Formats a video position in the browser player's established m:ss display. */
function fmtTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

/**
 * Renders the shared video controls and captions above a platform media surface.
 * @param props - Playback state and controls supplied by the player entry.
 * @returns The player chrome.
 */
export function VideoPlayerChrome({
  media,
  caption,
  captionsLang,
  fullscreen,
  className,
  children,
  playing,
  muted,
  duration,
  current,
  toggle,
  seek,
  toggleMute,
  toggleFullscreen,
}: ChromeProps): ReactElement {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box
      as="div"
      className={cm.cn(cm.position('relative'), cm.bgScrim, className)}
      style={fullscreen ? { flex: 1, overflow: 'hidden' } : { borderRadius: 8, overflow: 'hidden' }}
    >
      {media}
      <Box
        as="div"
        className={cm.cn(
          cm.flex({ align: 'center', gap: 'sm' }),
          cm.bgScrim,
          cm.textOnTone,
          cm.sp('px', 3),
          cm.sp('py', 2),
        )}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
      >
        {caption ? (
          <Text
            as="p"
            aria-live="polite"
            lang={captionsLang}
            className={cm.cn(
              cm.bgScrim,
              cm.textOnTone,
              cm.textSize('sm'),
              cm.sp('px', 3),
              cm.sp('py', 2),
            )}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: '100%',
              margin: 0,
              textAlign: 'center',
              pointerEvents: 'none',
            }}
            webStyle={{ whiteSpace: 'pre-line' }}
          >
            {caption}
          </Text>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onClick={toggle}
          aria-label={
            playing
              ? t('video.pause', {}, { defaultValue: 'Pause' })
              : t('video.play', {}, { defaultValue: 'Play' })
          }
        >
          {playing ? '⏸' : '▶'}
        </Button>
        <Text as="span" className={cm.textSize('xs')} style={{ minWidth: 64 }}>
          {fmtTime(current)} / {fmtTime(duration)}
        </Text>
        <RangeField
          type="range"
          min={0}
          max={duration || 0}
          step={0.1}
          value={current}
          onValueChange={seek}
          aria-label={t('video.seek', {}, { defaultValue: 'Seek' })}
          className={cm.flex1}
        />
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleMute}
          aria-label={
            muted
              ? t('video.unmute', {}, { defaultValue: 'Unmute' })
              : t('video.mute', {}, { defaultValue: 'Mute' })
          }
        >
          {muted ? '🔇' : '🔊'}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleFullscreen}
          aria-label={t('video.fullscreen', {}, { defaultValue: 'Fullscreen' })}
          aria-pressed={fullscreen}
        >
          ⛶
        </Button>
      </Box>
      {children}
    </Box>
  )
}
