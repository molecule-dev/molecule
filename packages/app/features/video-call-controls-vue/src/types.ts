/**
 * Types for the Vue video-call controls.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props for the {@link VideoCallControls} component. */
export interface VideoCallControlsProps {
  /** Custom controls to compose directly inside the bar (before Leave when legacy controls are present). */
  children?: VNodeChild
  /** Whether the local microphone is on. */
  audioEnabled?: boolean
  /** Called when the mute button is pressed. */
  onToggleAudio?: () => void
  /** Whether the local camera is on. */
  videoEnabled?: boolean
  /** Called when the camera button is pressed. */
  onToggleVideo?: () => void
  /** Whether the local screen share is running. */
  screenSharing?: boolean
  /** Called when the screen-share button is pressed (the button renders only when this is set). */
  onToggleScreenShare?: () => void
  /** Called when the leave button is pressed. */
  onLeave?: () => void
  /** Additional buttons to render before the leave button (chat, participants, etc.). */
  extraControls?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props for the {@link ParticipantTile} component. */
export interface ParticipantTileProps {
  /** Content to compose directly inside the participant tile. */
  children?: VNodeChild
  /** Participant display name. Passed as a prop or as the same-named slot — both work. */
  name?: VNodeChild
  /** Optional video stream slot — `<video>` element supplied by the app. */
  videoSlot?: VNodeChild
  /** Optional avatar shown when video is off. */
  avatarSlot?: VNodeChild
  /** Audio enabled (renders muted indicator when false). */
  audioEnabled?: boolean
  /** Hand-raised indicator. */
  handRaised?: boolean
  /** Whether this participant is currently speaking. */
  speaking?: boolean
  /** Whether this is the local user. */
  isLocal?: boolean
  /** Extra classes on the tile wrapper. */
  className?: string
}

/** Content and attributes shared by all participant tile regions. */
export interface ParticipantTileRegionProps extends Pick<
  ParticipantTileProps,
  'children' | 'className'
> {
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ParticipantTileMedia}. */
export type ParticipantTileMediaProps = ParticipantTileRegionProps

/** Props for {@link ParticipantTileName}. */
export type ParticipantTileNameProps = ParticipantTileRegionProps

/** Props for {@link ParticipantTileStatus}. */
export type ParticipantTileStatusProps = ParticipantTileRegionProps
