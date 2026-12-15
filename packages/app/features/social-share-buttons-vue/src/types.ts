/**
 * Types for the Vue social share buttons.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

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
  /** Content to render after the share buttons when no default slot is supplied. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}
