import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for the {@link VideoCallControls} component. */
export interface VideoCallControlsProps {
  /** Custom controls to compose directly inside the bar (before Leave when legacy controls are present). */
  children?: ReactNode
  audioEnabled?: boolean
  onToggleAudio?: () => void
  videoEnabled?: boolean
  onToggleVideo?: () => void
  screenSharing?: boolean
  onToggleScreenShare?: () => void
  onLeave?: () => void
  /** Additional buttons to render before the leave button (chat, participants, etc.). */
  extraControls?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Bottom controls bar for a video meeting — mute, camera, screen-share,
 * leave. Pure UI — apps own the WebRTC plumbing.
 * @param props - Component props (see {@link VideoCallControlsProps}).
 */
export function VideoCallControls({
  children,
  audioEnabled,
  onToggleAudio,
  videoEnabled,
  onToggleVideo,
  screenSharing,
  onToggleScreenShare,
  onLeave,
  extraControls,
  className,
}: VideoCallControlsProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const hasChildren = slot(children) != null
  const showAudio = !hasChildren || onToggleAudio !== undefined || audioEnabled !== undefined
  const showVideo = !hasChildren || onToggleVideo !== undefined || videoEnabled !== undefined
  const showLeave = !hasChildren || onLeave !== undefined
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'center', gap: 'sm' }),
        cm.sp('p', 3),
        className,
      )}
    >
      {showAudio && (
        <Button
          variant={audioEnabled ? 'solid' : 'outline'}
          onClick={onToggleAudio}
          aria-pressed={!audioEnabled}
        >
          {audioEnabled
            ? t('call.muteOn', {}, { defaultValue: '🎙' })
            : t('call.muteOff', {}, { defaultValue: '🔇' })}
        </Button>
      )}
      {showVideo && (
        <Button
          variant={videoEnabled ? 'solid' : 'outline'}
          onClick={onToggleVideo}
          aria-pressed={!videoEnabled}
        >
          {videoEnabled
            ? t('call.cameraOn', {}, { defaultValue: '📹' })
            : t('call.cameraOff', {}, { defaultValue: '🚫' })}
        </Button>
      )}
      {onToggleScreenShare && (
        <Button
          variant={screenSharing ? 'solid' : 'outline'}
          onClick={onToggleScreenShare}
          aria-pressed={!!screenSharing}
        >
          {t('call.share', {}, { defaultValue: '🖥' })}
        </Button>
      )}
      {extraControls}
      {children}
      {showLeave && (
        <Button variant="solid" color="error" onClick={onLeave}>
          {t('call.leave', {}, { defaultValue: 'Leave' })}
        </Button>
      )}
    </Box>
  )
}
