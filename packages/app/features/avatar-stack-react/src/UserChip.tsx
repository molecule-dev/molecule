import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import {
  type AnchorProps,
  type BoxProps,
  type ForwardedElementProps,
  getClassMap,
} from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-react'
import { Anchor, Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link UserChipBody}. */
export interface UserChipBodyProps {
  /** Primary and secondary text lines inside the chip body column. */
  children?: ReactNode
  /** Extra classes on the body column. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Stacked text column (name + optional subtitle) inside a composed {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipBodyProps}).
 * @returns The rendered body column.
 */
export function UserChipBody({ children, className, dataMolId }: UserChipBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.flex1, cm.stack(0), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Props for {@link UserChipName}. */
export interface UserChipNameProps {
  /** Display name content. */
  children?: ReactNode
  /** Extra classes on the name text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Styled display-name text element for composing a {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipNameProps}).
 * @returns The rendered name element.
 */
export function UserChipName({ children, className, dataMolId }: UserChipNameProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="span"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Props for {@link UserChipSubtitle}. */
export interface UserChipSubtitleProps {
  /** Secondary line content (role, email, handle). */
  children?: ReactNode
  /** Extra classes on the subtitle text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Styled secondary line (role / email / handle) for composing a {@link UserChip}.
 *
 * @param props - Component props (see {@link UserChipSubtitleProps}).
 * @returns The rendered subtitle element.
 */
export function UserChipSubtitle({
  children,
  className,
  dataMolId,
}: UserChipSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Props for {@link UserChip}. */
export interface UserChipProps extends ForwardedElementProps<
  BoxProps<ReactNode>,
  'children' | 'className'
> {
  /** Display name. Omit when composing freely with `children`. */
  name?: string
  /** Profile destination. Only the displayed name becomes a link; the avatar stays decorative. */
  href?: string
  /** Attributes for the canonical name link, including app styling and SPA navigation. */
  nameLinkProps?: ForwardedElementProps<AnchorProps<ReactNode>, 'href' | 'children'>
  /** Optional avatar image URL. */
  src?: string
  /** Optional secondary line (role / email / handle). */
  subtitle?: ReactNode
  /** Optional trailing content (action button, status dot, etc.). */
  trailing?: ReactNode
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer row. */
  className?: string
  /** Optional composable or trailing content rendered inside the chip row. */
  children?: ReactNode
}

/**
 * Avatar + name + optional subtitle row — useful in dropdowns, mention
 * pickers, assignment popovers, and row-level user references.
 * @param props - Component props (see {@link UserChipProps}).
 */
export function UserChip({
  name,
  href,
  nameLinkProps,
  src,
  subtitle: subtitleProp,
  trailing,
  size = 'sm',
  className,
  children,
  ...rest
}: UserChipProps): JSX.Element {
  const subtitle = slot(subtitleProp)
  const cm = getClassMap()
  const avatar = name !== undefined ? <Avatar src={src} alt={name} name={name} size={size} /> : null
  return (
    <Box {...rest} as="div" className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}>
      {/* A linked chip hides the avatar from assistive tech so the link is the one name read
          out; an unlinked chip keeps the plain avatar, the same DOM every framework port renders. */}
      {name !== undefined ? (
        href === undefined ? (
          avatar
        ) : (
          <Box as="div" aria-hidden="true">
            {avatar}
          </Box>
        )
      ) : null}
      {name !== undefined ? (
        <Box as="div" className={cm.cn(cm.flex1, cm.stack(0))}>
          {href === undefined ? (
            <Text as="span" className={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>
              {name}
            </Text>
          ) : (
            <Anchor
              data-mol-id="user-chip-profile"
              {...nameLinkProps}
              href={href}
              className={cm.cn(
                cm.textSize('sm'),
                cm.fontWeight('medium'),
                nameLinkProps?.className,
              )}
            >
              {name}
            </Anchor>
          )}
          {subtitle && (
            <Box as="span" className={cm.textSize('xs')}>
              {subtitle}
            </Box>
          )}
        </Box>
      ) : null}
      {trailing}
      {children}
    </Box>
  )
}
