import type { JSX, KeyboardEvent, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, GlyphIcon, Link, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Presence state of the contact shown in the avatar dot. */
export type MessagePreviewPresence = 'online' | 'away' | 'offline'

/** Props for {@link MessagePreview}. */
export interface MessagePreviewProps {
  /** Content to compose directly inside the row. */
  children?: ReactNode
  /** Contact display name (optional when composing with `children`). */
  name?: ReactNode
  /** Last-message preview line (optional when composing with `children`). */
  preview?: ReactNode
  /** Display timestamp (optional when composing with `children`). */
  timestamp?: ReactNode
  /** Unread count — 0 hides the pip. */
  unread?: number
  presence?: MessagePreviewPresence | null
  active?: boolean
  /** Material-symbols icon name (e.g. mail / chat / phone) shown ahead of the preview. */
  channelIcon?: string
  /** Override the initials computed from `name`. */
  initials?: string
  /** Optional href; when set, the row renders as a router link. */
  to?: string
  onClick?: () => void
  unreadAriaLabel?: string
  className?: string
}

/** Props for {@link MessagePreviewAvatar}. */
export interface MessagePreviewAvatarProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewBody}. */
export interface MessagePreviewBodyProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewHeader}. */
export interface MessagePreviewHeaderProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewName}. */
export interface MessagePreviewNameProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewTimestamp}. */
export interface MessagePreviewTimestampProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link MessagePreviewText}. */
export interface MessagePreviewTextProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/**
 * The avatar container of a {@link MessagePreview}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewAvatar({
  children,
  className,
  dataMolId,
}: MessagePreviewAvatarProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.messagePreviewAvatarWrap, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * The flexible text column of a {@link MessagePreview}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewBody({
  children,
  className,
  dataMolId,
}: MessagePreviewBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ direction: 'col', gap: 1 }), cm.flex1, cm.minW(0), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The header row (name + timestamp) of a {@link MessagePreview}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewHeader({
  children,
  className,
  dataMolId,
}: MessagePreviewHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 2 }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The sender/contact name inside a {@link MessagePreviewHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewName({
  children,
  className,
  dataMolId,
}: MessagePreviewNameProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
        cm.messagePreviewName,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * The timestamp inside a {@link MessagePreviewHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewTimestamp({
  children,
  className,
  dataMolId,
}: MessagePreviewTimestampProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.messagePreviewTimestamp, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * The message snippet paragraph of a {@link MessagePreview}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function MessagePreviewText({
  children,
  className,
  dataMolId,
}: MessagePreviewTextProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      className={cm.cn(cm.textSize('xs'), cm.messagePreviewText, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Derives up to two uppercase initials from a string ReactNode. */
function deriveInitials(value: ReactNode): string {
  if (typeof value !== 'string') return ''
  return value
    .split(' ')
    .map((part) => part[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

/**
 * Conversation / thread preview row. Renders as a `<Link>` when `to` is
 * provided (requires the app's router — `RouterProvider`), otherwise as a
 * `<div>` — a focusable button in the a11y tree (`role="button"`,
 * `tabIndex={0}`) when `onClick` is given, with Enter / Space activating it,
 * matching native button keyboard semantics.
 * @param props - Component props (see {@link MessagePreviewProps}).
 */
export function MessagePreview({
  children,
  name,
  preview,
  timestamp,
  unread = 0,
  presence,
  active = false,
  channelIcon,
  initials,
  to,
  onClick,
  unreadAriaLabel,
  className,
}: MessagePreviewProps): JSX.Element {
  const cm = getClassMap()
  const hasChildren = slot(children) != null
  const hasLegacy =
    slot(name) != null ||
    slot(preview) != null ||
    slot(timestamp) != null ||
    initials !== undefined ||
    presence != null ||
    channelIcon !== undefined ||
    unread > 0
  const showLegacy = !hasChildren || hasLegacy
  const initialsLabel = initials ?? deriveInitials(name)
  const presenceFill =
    presence === 'online'
      ? cm.messagePreviewPresenceOnline
      : presence === 'away'
        ? cm.messagePreviewPresenceAway
        : cm.messagePreviewPresenceOffline

  const body = (
    <>
      {showLegacy && (
        <>
          <Box as="div" className={cm.messagePreviewAvatarWrap}>
            <Box
              as="div"
              className={cm.cn(
                cm.flex({ align: 'center', justify: 'center' }),
                cm.w(9),
                cm.h(9),
                cm.roundedFull,
                cm.fontWeight('bold'),
                cm.textSize('xs'),
                cm.messagePreviewAvatar,
              )}
            >
              {initialsLabel}
            </Box>
            {presence ? (
              <Box
                as="span"
                aria-hidden="true"
                className={cm.cn(
                  cm.messagePreviewPresenceDot,
                  cm.w(2),
                  cm.h(2),
                  cm.roundedFull,
                  presenceFill,
                )}
              />
            ) : null}
          </Box>
          <Box
            as="div"
            className={cm.cn(cm.flex({ direction: 'col', gap: 1 }), cm.flex1, cm.minW(0))}
          >
            <Box
              as="div"
              className={cm.cn(cm.flex({ justify: 'between', align: 'center', gap: 2 }))}
            >
              <Text
                as="span"
                className={cm.cn(
                  cm.textSize('sm'),
                  cm.fontWeight(unread > 0 ? 'bold' : 'semibold'),
                  cm.messagePreviewName,
                )}
              >
                {name}
              </Text>
              <Text as="span" className={cm.cn(cm.textSize('xs'), cm.messagePreviewTimestamp)}>
                {timestamp}
              </Text>
            </Box>
            <Box as="div" className={cm.cn(cm.flex({ align: 'center', gap: 2 }))}>
              {channelIcon ? (
                <GlyphIcon
                  name={channelIcon}
                  className={cm.messagePreviewChannelIcon}
                  style={{ fontSize: 14 }}
                  aria-hidden="true"
                />
              ) : null}
              <Text as="p" className={cm.cn(cm.textSize('xs'), cm.messagePreviewText)}>
                {preview}
              </Text>
              {unread > 0 ? (
                <Text
                  as="span"
                  aria-label={unreadAriaLabel ?? `${unread} unread`}
                  className={cm.cn(
                    cm.flex({ align: 'center', justify: 'center' }),
                    cm.fontWeight('bold'),
                    cm.roundedFull,
                    cm.messagePreviewUnreadPip,
                  )}
                >
                  {unread}
                </Text>
              ) : null}
            </Box>
          </Box>
        </>
      )}
      {children}
    </>
  )

  const wrapperClass = cm.cn(
    cm.flex({ gap: 3, align: 'center' }),
    cm.sp('px', 4),
    cm.sp('py', 3),
    cm.messagePreviewRow,
    active ? cm.messagePreviewRowActive : cm.messagePreviewRowHover,
    className,
  )

  if (to) {
    return (
      <Link onClick={onClick} className={wrapperClass} to={to}>
        {body}
      </Link>
    )
  }
  // When the row is interactive, promote the <div> to a real button in the
  // a11y tree: role/tabIndex make it focusable and Enter/Space activate it,
  // matching native button keyboard semantics.
  const handleKeyDown = onClick
    ? (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }
    : undefined
  return (
    <Pressable
      as="div"
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      className={wrapperClass}
    >
      {body}
    </Pressable>
  )
}

export default MessagePreview
