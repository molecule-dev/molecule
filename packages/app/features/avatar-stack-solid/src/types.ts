/**
 * Types for the Solid avatar stack and user chip.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Represents a single person entry rendered inside an AvatarStack. */
export interface AvatarStackPerson {
  /** Display name (also used to generate the text fallback). */
  name: string
  /** Optional avatar image URL. */
  src?: string
  /** Optional alt text — defaults to `name`. */
  alt?: string
}

/** Props accepted by the {@link AvatarStack} component. */
export interface AvatarStackProps {
  /** People to render. */
  people?: AvatarStackPerson[]
  /** Maximum visible avatars. Remaining are summarised in an "overflow" chip. */
  max?: number
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer stack. */
  className?: string
  /** Optional additional or custom avatar items rendered inside the stack. */
  children?: JSX.Element
}

/** Props accepted by the {@link UserChipBody} component. */
export interface UserChipBodyProps {
  /** Primary and secondary text lines inside the chip body column. */
  children?: JSX.Element
  /** Extra classes on the body column. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link UserChipName} component. */
export interface UserChipNameProps {
  /** Display name content. */
  children?: JSX.Element
  /** Extra classes on the name text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link UserChipSubtitle} component. */
export interface UserChipSubtitleProps {
  /** Secondary line content (role, email, handle). */
  children?: JSX.Element
  /** Extra classes on the subtitle text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link UserChip} component. */
export interface UserChipProps extends JSX.HTMLAttributes<HTMLDivElement> {
  /** Display name. Omit when composing freely with `children`. */
  name?: string
  /** Profile destination. Only the displayed name becomes a link. */
  href?: string
  /** Name-link attributes and events, including app styling and SPA navigation. */
  nameLinkProps?: Omit<
    JSX.AnchorHTMLAttributes<HTMLAnchorElement>,
    'href' | 'children' | 'innerHTML' | 'textContent'
  > & {
    /** Extra name-link classes (the React-compatible spelling). */
    className?: string
  }
  /** Optional avatar image URL. */
  src?: string
  /** Optional secondary line (role / email / handle). */
  subtitle?: JSX.Element
  /** Optional trailing content (action button, status dot, etc.). */
  trailing?: JSX.Element
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer row. */
  className?: string
  /** Optional composable or trailing content rendered inside the chip row. */
  children?: JSX.Element
}
