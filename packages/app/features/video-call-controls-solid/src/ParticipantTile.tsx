/**
 * Solid participant tile for a video grid.
 *
 * Solid counterpart of `@molecule/app-video-call-controls-react`'s
 * `ParticipantTile` — the same props (React names), the same ClassMap tokens,
 * and the same DOM for the same input.
 *
 * @module
 */

import type { Component, JSX } from 'solid-js'

import { rendersNode, resolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type {
  ParticipantTileMediaProps,
  ParticipantTileNameProps,
  ParticipantTileProps,
  ParticipantTileStatusProps,
} from './types.js'

/** The centered media layer's inline style, exactly as React writes it. */
const CENTER_STYLE =
  'position: absolute; inset: 0px; display: flex; align-items: center; justify-content: center'

/** The name badge's inline style, exactly as React writes it. */
const BADGE_STYLE =
  'position: absolute; left: 8px; bottom: 8px; padding: 2px 6px; border-radius: 4px; font-size: 12px'

/** The indicators row's inline style, exactly as React writes it. */
const INDICATORS_STYLE = 'position: absolute; right: 8px; bottom: 8px; display: flex; gap: 6px'

/** The status region's inline position offset, matching React's `style={{ right: 8, bottom: 8 }}`. */
const STATUS_STYLE = 'right: 8px; bottom: 8px'

/** One indicator glyph's inline style, exactly as React writes it. */
const ICON_STYLE = 'font-size: 12px'

/** Centered full-bleed stage for a participant's video stream or avatar fallback. */
export const ParticipantTileMedia: Component<ParticipantTileMediaProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.position('absolute'),
        cm.inset0,
        cm.flex({ align: 'center', justify: 'center' }),
        props.className,
      )}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </div>
  )
}

/** Bottom-left scrim overlay badge for the participant's display name. */
export const ParticipantTileName: Component<ParticipantTileNameProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(cm.bgScrim, cm.textOnTone, props.className)}
      data-mol-id={props.dataMolId}
      style={BADGE_STYLE}
    >
      {props.children}
    </div>
  )
}

/** Bottom-right status indicator group for mute, hand-raised, or custom badges. */
export const ParticipantTileStatus: Component<ParticipantTileStatusProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.position('absolute'),
        cm.flex({ align: 'center', gap: 'xs' }),
        props.className,
      )}
      data-mol-id={props.dataMolId}
      style={STATUS_STYLE}
    >
      {props.children}
    </div>
  )
}

/**
 * Single participant tile for a video grid. Apps supply the video element via
 * `videoSlot`; this component renders the surrounding chrome (name badge, mute
 * indicator, hand-raised, speaking ring).
 *
 * Tiles are fixed 16:9 theme surfaces (`cm.surface` background, theme ink) with
 * a scrim name badge (`cm.bgScrim`, inverse text) and a success-tone speaking
 * ring (`cm.textTone('success')` ink, `currentColor` outline); supply the
 * `<video>` element via `videoSlot` and a fallback via `avatarSlot`.
 *
 * @param props - Component props (see {@link ParticipantTileProps}).
 * @returns The rendered participant tile.
 */
export const ParticipantTile: Component<ParticipantTileProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const content = resolveNode(() => props.children)
  const nameNode = resolveNode(() => props.name)
  const videoNode = resolveNode(() => props.videoSlot)
  const avatarNode = resolveNode(() => props.avatarSlot)
  /** React's `audioEnabled = true` default. */
  const audioEnabled = (): boolean => props.audioEnabled ?? true
  const hasChildren = (): boolean => rendersNode(content())
  const showMedia = (): boolean =>
    !hasChildren() || rendersNode(videoNode()) || rendersNode(avatarNode())
  const showNameBadge = (): boolean =>
    !hasChildren() || rendersNode(nameNode()) || Boolean(props.isLocal)
  const showStatus = (): boolean => !hasChildren() || !audioEnabled() || Boolean(props.handRaised)
  const classes = (): string =>
    cm.cn(
      cm.position('relative'),
      cm.surface,
      props.speaking ? cm.textTone('success') : undefined,
      props.className,
    )
  const rootStyle = (): string =>
    [
      'aspect-ratio: 16 / 9',
      'border-radius: 8px',
      'overflow: hidden',
      ...(props.speaking ? ['outline: 3px solid currentColor'] : []),
    ].join('; ')
  /** React's `videoSlot ?? avatarSlot`: the video wins when supplied. */
  const media = (): JSX.Element => (videoNode() ?? avatarNode()) as JSX.Element
  return (
    <div class={classes()} style={rootStyle()}>
      {showMedia() && <div style={CENTER_STYLE}>{media()}</div>}
      {showNameBadge() && (
        <div class={cm.cn(cm.bgScrim, cm.textOnTone)} style={BADGE_STYLE}>
          {nameNode()}
          {props.isLocal ? ` ${t('call.label.you', {}, { defaultValue: '(you)' })}` : ''}
        </div>
      )}
      {showStatus() && (
        <div style={INDICATORS_STYLE}>
          {!audioEnabled() && (
            <span
              aria-label={t('call.aria.muted', {}, { defaultValue: 'Muted' })}
              style={ICON_STYLE}
            >
              🔇
            </span>
          )}
          {props.handRaised && (
            <span
              aria-label={t('call.aria.handRaised', {}, { defaultValue: 'Hand raised' })}
              style={ICON_STYLE}
            >
              ✋
            </span>
          )}
        </div>
      )}
      {content()}
    </div>
  )
}
