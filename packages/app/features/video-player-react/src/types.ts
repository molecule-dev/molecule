import type { ReactNode } from 'react'

/** Props for the `VideoPlayer` component. */
export interface VideoPlayerProps {
  /** Video URL. */
  src: string
  /** Optional poster image URL. */
  poster?: string
  /** Caption track URL (.vtt). */
  captionsSrc?: string
  /** Caption language code. */
  captionsLang?: string
  /**
   * Human-readable name of the captions track (the track's `label`, which
   * screen readers and the browser's caption menu announce). Defaults
   * through i18n (`video.captions`, English "Captions").
   */
  captionsLabel?: string
  /** Autoplay (must be muted to work in most browsers). */
  autoPlay?: boolean
  /** Initial muted state. */
  defaultMuted?: boolean
  /** Called on play/pause/end events. */
  onPlay?: () => void
  onPause?: () => void
  onEnded?: () => void
  /** Extra classes. */
  className?: string
  /** Optional composable child content rendered inside the player container after the controls. */
  children?: ReactNode
}
