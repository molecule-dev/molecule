import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for the {@link ParticipantTile} component. */
export interface ParticipantTileProps {
  /** Content to compose directly inside the participant tile. */
  children?: ReactNode
  /** Participant display name. */
  name?: ReactNode
  /** Optional video stream slot — `<video>` element supplied by the app. */
  videoSlot?: ReactNode
  /** Optional avatar shown when video is off. */
  avatarSlot?: ReactNode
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

/**
 * Centered full-bleed stage for a participant's video stream or avatar fallback.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ParticipantTileMedia({
  children,
  className,
  dataMolId,
}: ParticipantTileMediaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.position('absolute'),
        cm.inset0,
        cm.flex({ align: 'center', justify: 'center' }),
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Bottom-left scrim overlay badge for the participant's display name.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ParticipantTileName({
  children,
  className,
  dataMolId,
}: ParticipantTileNameProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.bgScrim, cm.textOnTone, className)}
      data-mol-id={dataMolId}
      style={{ position: 'absolute', left: 8, bottom: 8, borderRadius: 4 }}
      webStyle={{ padding: '2px 6px', fontSize: 12 }}
    >
      {children}
    </Box>
  )
}

/**
 * Bottom-right status indicator group for mute, hand-raised, or custom badges.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ParticipantTileStatus({
  children,
  className,
  dataMolId,
}: ParticipantTileStatusProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.position('absolute'), cm.flex({ align: 'center', gap: 'xs' }), className)}
      data-mol-id={dataMolId}
      style={{ right: 8, bottom: 8 }}
    >
      {children}
    </Box>
  )
}

/**
 * Single participant tile for a video grid. Apps supply the video
 * element via `videoSlot`; this component renders the surrounding
 * chrome (name badge, mute indicator, hand-raised, speaking ring).
 * @param props - Component props (see {@link ParticipantTileProps}).
 */
export function ParticipantTile({
  children,
  name,
  videoSlot,
  avatarSlot,
  audioEnabled = true,
  handRaised,
  speaking,
  isLocal,
  className,
}: ParticipantTileProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const hasChildren = slot(children) != null
  const showMedia = !hasChildren || slot(videoSlot) != null || slot(avatarSlot) != null
  const showNameBadge = !hasChildren || slot(name) != null || Boolean(isLocal)
  const showStatus = !hasChildren || !audioEnabled || Boolean(handRaised)
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.position('relative'),
        cm.surface,
        speaking ? cm.textTone('success') : undefined,
        className,
      )}
      /* mol-bespoke-tile: the tile's canvas, not theme chrome — the caller
         fills it with a `<video>`; the background/ink come from `cm.surface`
         and the theme, and the speaking ring is a status outline whose colour
         rides the success tone (`cm.textTone('success')` sets the element's
         ink; `currentColor` paints the ring with it). */
      style={{ borderRadius: 8, overflow: 'hidden' }}
      webStyle={{ aspectRatio: '16 / 9', outline: speaking ? '3px solid currentColor' : undefined }}
    >
      {showMedia && (
        <Box
          as="div"
          style={{
            position: 'absolute',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          webStyle={{ inset: 0 }}
        >
          {videoSlot ?? avatarSlot}
        </Box>
      )}
      {showNameBadge && (
        <Box
          as="div"
          className={cm.cn(cm.bgScrim, cm.textOnTone)}
          style={{ position: 'absolute', left: 8, bottom: 8, borderRadius: 4 }}
          webStyle={{ padding: '2px 6px', fontSize: 12 }}
        >
          {name}
          {isLocal ? ` ${t('call.label.you', {}, { defaultValue: '(you)' })}` : ''}
        </Box>
      )}
      {showStatus && (
        <Box
          as="div"
          style={{ position: 'absolute', right: 8, bottom: 8, display: 'flex', gap: 6 }}
        >
          {!audioEnabled && (
            <Text
              as="span"
              aria-label={t('call.aria.muted', {}, { defaultValue: 'Muted' })}
              style={{ fontSize: 12 }}
            >
              🔇
            </Text>
          )}
          {handRaised && (
            <Text
              as="span"
              aria-label={t('call.aria.handRaised', {}, { defaultValue: 'Hand raised' })}
              style={{ fontSize: 12 }}
            >
              ✋
            </Text>
          )}
        </Box>
      )}
      {children}
    </Box>
  )
}
