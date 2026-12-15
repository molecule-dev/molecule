/**
 * Types for the Svelte video-call controls.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** A node-valued prop: a Svelte snippet, or plain text/number. */
type VideoCallNode = Snippet | string | number

/** Props for the {@link VideoCallControls} component. */
export interface VideoCallControlsProps {
  /** Custom controls to compose directly inside the bar (before Leave when legacy controls are present). */
  children?: VideoCallNode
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
  /** Additional buttons to render before the leave button — a snippet or a plain string. */
  extraControls?: VideoCallNode
  /** Extra classes. */
  className?: string
}

/** Props for the {@link ParticipantTile} component. */
export interface ParticipantTileProps {
  /** Content to compose directly inside the participant tile. */
  children?: VideoCallNode
  /** Participant display name — a snippet or a plain string. */
  name?: VideoCallNode
  /** Optional video stream slot — a snippet rendering the app's `<video>` element. */
  videoSlot?: VideoCallNode
  /** Optional avatar shown when video is off — a snippet or a plain string. */
  avatarSlot?: VideoCallNode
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

/** Props for `ParticipantTileMedia`. */
export type ParticipantTileMediaProps = ParticipantTileRegionProps

/** Props for `ParticipantTileName`. */
export type ParticipantTileNameProps = ParticipantTileRegionProps

/** Props for `ParticipantTileStatus`. */
export type ParticipantTileStatusProps = ParticipantTileRegionProps
