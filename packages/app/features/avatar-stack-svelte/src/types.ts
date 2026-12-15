/**
 * Types for the Svelte avatar stack and user chip.
 *
 * @module
 */

import type { Snippet } from 'svelte'
import type { HTMLAnchorAttributes, HTMLAttributes } from 'svelte/elements'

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
  children?: Snippet
}

/** Props accepted by the {@link UserChipBody} component. */
export interface UserChipBodyProps {
  /** Primary and secondary text lines inside the chip body column. */
  children?: Snippet
  /** Extra classes on the body column. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link UserChipName} component. */
export interface UserChipNameProps {
  /** Display name content. */
  children?: Snippet
  /** Extra classes on the name text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link UserChipSubtitle} component. */
export interface UserChipSubtitleProps {
  /** Secondary line content (role, email, handle). */
  children?: Snippet
  /** Extra classes on the subtitle text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/**
 * Props accepted by the {@link UserChip} component — the same props
 * `@molecule/app-avatar-stack-react` accepts. Node props are snippets or plain
 * strings.
 */
export interface UserChipProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'class'> {
  /** Display name. Omit when composing freely with `children`. */
  name?: string
  /** Profile destination. Only the displayed name becomes a link. */
  href?: string
  /** Name-link attributes and events, including React-compatible `className` and `onClick`. */
  nameLinkProps?: Omit<HTMLAnchorAttributes, 'href' | 'children' | 'class'> & {
    /** Extra name-link classes. */
    className?: string
    /** Extra name-link classes (the native Svelte spelling). */
    class?: string
    /** App router or click handler (the React-compatible spelling). */
    onClick?: (event: MouseEvent) => void
  }
  /** Root click handler (the React-compatible spelling; native `onclick` also works). */
  onClick?: (event: MouseEvent) => void
  /** Extra root classes (the native Svelte spelling). */
  class?: string
  /** Optional avatar image URL. */
  src?: string
  /** Optional secondary line (role / email / handle; a string or a snippet). */
  subtitle?: Snippet | string
  /** Optional trailing content (action button, status dot, etc.; a snippet). */
  trailing?: Snippet
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer row. */
  className?: string
  /** Optional composable or trailing content rendered inside the chip row. */
  children?: Snippet
}
