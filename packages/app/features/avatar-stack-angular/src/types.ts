/**
 * Types of `@molecule/app-avatar-stack-angular` — the Angular counterpart of
 * `@molecule/app-avatar-stack-react`, same props and DOM.
 *
 * @module
 */

/** Represents a single person entry rendered inside an AvatarStack. */
export interface AvatarStackPerson {
  /** Display name (also used to generate the text fallback). */
  name: string
  /** Optional avatar image URL. */
  src?: string
  /** Optional alt text — defaults to `name`. */
  alt?: string
}

/**
 * Props accepted by {@link AvatarStack} — the same props
 * `@molecule/app-avatar-stack-react` accepts. The list itself is the `people`
 * input, so every prop is bindable.
 */
export interface AvatarStackProps {
  /** People to render. */
  people?: AvatarStackPerson[]
  /** Maximum visible avatars. Remaining are summarised in an "overflow" chip. */
  max?: number
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer stack. */
  className?: string
  /** Optional additional or custom avatar items projected as default content. */
  children?: unknown
}

/** Props accepted by {@link UserChipBody}. */
export interface UserChipBodyProps {
  /** Primary and secondary text lines projected inside the chip body column. */
  children?: unknown
  /** Extra classes on the body column. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link UserChipName}. */
export interface UserChipNameProps {
  /** Display name content projected as default content. */
  children?: unknown
  /** Extra classes on the name text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by {@link UserChipSubtitle}. */
export interface UserChipSubtitleProps {
  /** Secondary line content (role, email, handle), projected as default content. */
  children?: unknown
  /** Extra classes on the subtitle text element. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Attributes for the canonical UserChip name link; other native attributes are accepted by name. */
interface UserChipNameLinkProps {
  /** Extra name-link classes. */
  className?: string
  /** Extra name-link classes (the native HTML spelling). */
  class?: string
  /** Browsing context for the profile destination. */
  target?: string
  /** Relationship to the profile destination. */
  rel?: string
  /** App router or click handler; receives the native link event. */
  onClick?: (event: MouseEvent) => void
  /** React-style inline style values. */
  style?: Record<string, string | number | undefined | null>
  /** Additional native attributes and event handlers, using `onClick`-style event names. */
  [attribute: string]: unknown
}

/**
 * Props accepted by {@link UserChip} — the same props
 * `@molecule/app-avatar-stack-react` accepts. Node props (`subtitle`,
 * `trailing`) are projected content in Angular (an input cannot carry a node),
 * so they are typed `unknown`: pass them in the host template, projected as
 * `[slot=subtitle]` / `[slot=trailing]`.
 */
export interface UserChipProps {
  /** Display name. Omit when composing freely with projected default content. */
  name?: string
  /** Profile destination. Only the displayed name becomes a link. */
  href?: string
  /** Attributes and events for the canonical name link. */
  nameLinkProps?: UserChipNameLinkProps
  /** Optional avatar image URL. */
  src?: string
  /** Optional secondary line (role / email / handle), projected as `[slot=subtitle]` content. */
  subtitle?: unknown
  /** Optional trailing content (action button, status dot, etc.), projected as `[slot=trailing]` content. */
  trailing?: unknown
  /** Avatar size preset. */
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes on the outer row. */
  className?: string
  /** Optional composable or trailing content projected as default content. */
  children?: unknown
}
