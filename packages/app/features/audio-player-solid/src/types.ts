/**
 * Types for the Solid HTML5 audio player.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link AudioPlayer} component. */
export interface AudioPlayerProps {
  /** Audio source URL (a file, a stream or a data URI). */
  src?: string
  /** Optional title / track name. */
  title?: JSX.Element
  /** Optional artist / source label. */
  subtitle?: JSX.Element
  /** Optional waveform / visualizer slot rendered above the controls. */
  visualizer?: JSX.Element
  /**
   * WebVTT captions file URL. When set, the player loads it on the media
   * element's captions `<track>` and shows the current caption under the
   * controls, in a polite live region that screen readers announce. Without
   * it the track is empty and no caption line is shown.
   */
  captions?: string
  /** BCP 47 language for the captions track and the visible caption text. */
  captionsLang?: string
  /**
   * Human-readable name of the captions track. Defaults through i18n
   * (`audio.captions`, English "Captions").
   */
  captionsLabel?: string
  /** Initial muted state. */
  defaultMuted?: boolean
  /** Autoplay (browser may block). Passed to the `<audio>` element. */
  autoPlay?: boolean
  /** Called when the media starts playing. */
  onPlay?: () => void
  /** Called when the media is paused. */
  onPause?: () => void
  /** Called when the media reaches its end. */
  onEnded?: () => void
  /** Composable child content. */
  children?: JSX.Element
  /** Extra classes on the outer wrapper. */
  className?: string
}

/** Props accepted by the {@link AudioPlayerHeader} component. */
export interface AudioPlayerHeaderProps {
  /** Header content (title and subtitle). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AudioPlayerTitle} component. */
export interface AudioPlayerTitleProps {
  /** Track title content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AudioPlayerSubtitle} component. */
export interface AudioPlayerSubtitleProps {
  /** Track subtitle / artist content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AudioPlayerVisualizer} component. */
export interface AudioPlayerVisualizerProps {
  /** Waveform / visualizer content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}

/** Props accepted by the {@link AudioPlayerControls} component. */
export interface AudioPlayerControlsProps {
  /** Playback controls content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** Optional automation id (`data-mol-id`). */
  dataMolId?: string
}
