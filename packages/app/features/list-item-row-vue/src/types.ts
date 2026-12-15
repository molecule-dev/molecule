/**
 * Types for the Vue generic list-item row.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type { ButtonProps, ButtonSize, ButtonVariant, ColorVariant } from '@molecule/app-ui'

/** Per-slot class name overrides for {@link ListItemRow}. */
export interface ListItemRowClassNames {
  /** Extra classes for the outer row wrapper. */
  root?: string
  /** Extra classes for the title line. */
  title?: string
  /** Extra classes for the subtitle line. */
  subtitle?: string
  /** Extra classes for the metadata line. */
  metadata?: string
  /** Extra classes for the leading slot wrapper. */
  leading?: string
  /** Extra classes for the actions wrapper. */
  actions?: string
}

/** Props accepted by the {@link ListItemRow} component. */
export interface ListItemRowProps {
  /** Content to compose directly inside the row. */
  children?: VNodeChild
  /** Title — first line. A prop or the same-named slot — both work. */
  title?: VNodeChild
  /** Optional second line (excerpt, description). A prop or the same-named slot — both work. */
  subtitle?: VNodeChild
  /** Optional third line (metadata — timestamps, counts, tags). A prop or the same-named slot — both work. */
  metadata?: VNodeChild
  /** Optional leading slot — icon, avatar, thumbnail image. A prop or the same-named slot — both work. */
  leading?: VNodeChild
  /** Optional right-side actions (buttons, action menu). A prop or the same-named slot — both work. */
  actions?: VNodeChild
  /** Loaded boolean action rendered as its own native button, independently of read-only metadata. */
  toggle?: {
    /** The loaded server value. */
    value: boolean
    /** Saves the desired boolean and resolves with the server-confirmed boolean. */
    commit: (desired: boolean) => Promise<boolean>
    /** Label when the displayed value is true. */
    activeLabel: VNodeChild
    /** Label when the displayed value is false. */
    inactiveLabel: VNodeChild
    /** Receives a failed save after the toggle restored the last confirmed value. */
    onError?: (error: unknown) => void
    /** Button variant. */
    variant?: ButtonVariant
    /** Button color. */
    color?: ColorVariant
    /** Button size. */
    size?: ButtonSize
    /** Whether the button stretches to fill its container. */
    fullWidth?: boolean
    /** Disables the toggle (permissions, never a pending save). */
    disabled?: boolean
    /** Left icon. */
    leftIcon?: VNodeChild
    /** Right icon. */
    rightIcon?: VNodeChild
    /** Extra classes. */
    className?: string
    /** Inline style object (React camelCase). */
    style?: ButtonProps['style']
    /** `data-testid`. */
    testId?: string
  }
  /**
   * Called when the row is activated. The whole row is clickable through a
   * transparent native button over it, named by the title; the inner controls
   * (the `actions` slot) sit above it and keep their own clicks.
   */
  onClick?: () => void
  /**
   * Destination URL. When set and not `disabled`, renders the full-row hit
   * target as a native `<a>` named by the title (also invoking `onClick` if
   * given).
   */
  href?: string
  /** When true, sets `aria-current="true"` on the row — no built-in visual highlight; style it via `className` or host CSS. */
  selected?: boolean
  /** When true, renders in a disabled visual state. */
  disabled?: boolean
  /** Dense vs comfortable spacing. Defaults to `'comfortable'`. */
  density?: 'comfortable' | 'compact'
  /** Extra classes. */
  className?: string
  /** Per-slot class name overrides. */
  classNames?: ListItemRowClassNames
}

/** Props for {@link ListItemRowLeading}. */
export interface ListItemRowLeadingProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowBody}. */
export interface ListItemRowBodyProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowTitle}. */
export interface ListItemRowTitleProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowSubtitle}. */
export interface ListItemRowSubtitleProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowMetadata}. */
export interface ListItemRowMetadataProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowActions}. */
export interface ListItemRowActionsProps {
  /** Region content. */
  children?: VNodeChild
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}
