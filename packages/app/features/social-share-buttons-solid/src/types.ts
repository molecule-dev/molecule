/**
 * Types for the Solid social share buttons.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/**
 * Supported social/sharing platforms for the share-buttons widget.
 */
export type SocialPlatform = 'twitter' | 'x' | 'linkedin' | 'facebook' | 'reddit' | 'email' | 'copy'

/** Props for the {@link SocialShareButtons} component. */
export interface SocialShareButtonsProps {
  /** URL to share. */
  url: string
  /** Optional share text / title. */
  title?: string
  /** Platforms to include (order = display order). */
  platforms?: SocialPlatform[]
  /** Visual size. */
  size?: 'sm' | 'md'
  /** Content to render after the share buttons. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}
