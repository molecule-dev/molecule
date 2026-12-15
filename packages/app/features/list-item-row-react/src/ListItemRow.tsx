import { type JSX, type ReactNode, useId } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { OptimisticToggleButton, type OptimisticToggleButtonProps } from '@molecule/app-ui-react'
import { Anchor, Box, Pressable } from '@molecule/app-ui-react/elements'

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

/** Props for {@link ListItemRow}. */
export interface ListItemRowProps {
  /** Content to compose directly inside the row. */
  children?: ReactNode
  /** Title — first line. */
  title?: ReactNode
  /** Optional second line (excerpt, description). */
  subtitle?: ReactNode
  /** Optional third line (metadata — timestamps, counts, tags). */
  metadata?: ReactNode
  /** Optional leading slot — icon, avatar, thumbnail image. */
  leading?: ReactNode
  /** Optional right-side actions (buttons, action menu). */
  actions?: ReactNode
  /** Loaded boolean action rendered as a native button, independently of read-only metadata. */
  toggle?: OptimisticToggleButtonProps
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
  /** When true, renders in a disabled visual state and disables the open button. */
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
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowBody}. */
export interface ListItemRowBodyProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowTitle}. */
export interface ListItemRowTitleProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowSubtitle}. */
export interface ListItemRowSubtitleProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowMetadata}. */
export interface ListItemRowMetadataProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link ListItemRowActions}. */
export interface ListItemRowActionsProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/**
 * Leading media/icon region of a list-item row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowLeading({
  children,
  className,
  dataMolId,
}: ListItemRowLeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Flexible text column region of a list-item row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowBody({
  children,
  className,
  dataMolId,
}: ListItemRowBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex1, cm.stack(0 as const), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Primary title line of a list-item row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowTitle({
  children,
  className,
  dataMolId,
}: ListItemRowTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Secondary subtitle line of a list-item row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowSubtitle({
  children,
  className,
  dataMolId,
}: ListItemRowSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Tertiary metadata line of a list-item row.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowMetadata({
  children,
  className,
  dataMolId,
}: ListItemRowMetadataProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Trailing actions region positioned above the row open target.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function ListItemRowActions({
  children,
  className,
  dataMolId,
}: ListItemRowActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.shrink0, cm.position('relative'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Generic "thumbnail + text + actions" row — used everywhere:
 * navigation lists, mobile menus, inbox-style threads, search
 * results, picker dialogs, bookmark lists, etc.
 *
 * With `onClick` the whole row is clickable through a transparent native
 * `<button type="button">` stretched over it — named by the title
 * (`aria-labelledby`) — so mouse and keyboard users get the same action and
 * the hit area is the whole row, not just the text. The `actions` slot sits above that button (a
 * `position: relative` wrapper), so its clicks stay its own; everything else
 * sits under it, so a click anywhere else on the row runs the handler.
 * `disabled` disables the button and drops the pointer cursor.
 * Unstyled apart from the transparent button, so the row looks as it did.
 *
 * Different from `<RowWithActions>` in `@molecule/app-data-table-ui-react`
 * in NOT being a `<tr>` — use this for non-table lists.
 * @param props - Component props (see {@link ListItemRowProps}).
 */
export function ListItemRow({
  children,
  title,
  subtitle,
  metadata,
  leading: leadingProp,
  actions: actionsProp,
  toggle,
  onClick,
  href,
  selected,
  disabled,
  density = 'comfortable',
  className,
  classNames,
}: ListItemRowProps): JSX.Element {
  const leading = slot(leadingProp)
  const actions = slot(actionsProp)
  const cm = getClassMap()
  const nameId = useId()
  const isLink = Boolean(href && !disabled)
  const hasOpenTarget = isLink || Boolean(onClick)
  const hasChildren = slot(children) != null
  const hasTitle = slot(title) != null
  const showTextColumn =
    !hasChildren || hasTitle || slot(subtitle) != null || slot(metadata) != null
  const contentId = hasOpenTarget && hasChildren && !hasTitle ? `${nameId}-content` : undefined
  const openLabelledBy = contentId ?? nameId

  return (
    <Box
      as="div"
      id={contentId}
      aria-current={selected ? true : undefined}
      aria-disabled={disabled}
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.sp('px', 3),
        density === 'compact' ? cm.sp('py', 2) : cm.sp('py', 3),
        hasOpenTarget ? cm.position('relative') : undefined,
        classNames?.root,
        className,
      )}
      style={disabled ? { opacity: 0.5 } : undefined}
    >
      {isLink ? (
        <Anchor
          href={href!}
          aria-labelledby={openLabelledBy}
          data-mol-id="list-item-row-open"
          onClick={onClick ? () => onClick() : undefined}
          className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
        />
      ) : (
        onClick && (
          <Pressable
            as="button"
            type="button"
            aria-labelledby={openLabelledBy}
            data-mol-id="list-item-row-open"
            disabled={disabled}
            onClick={() => {
              if (!disabled) onClick()
            }}
            /* mol-bespoke-button: the whole row is the hit area, not a CTA — an
               empty, transparent button over the row; the inline background/
               border/padding are native resets. */
            className={cm.cn(
              cm.position('absolute'),
              cm.inset0,
              disabled ? undefined : cm.cursorPointer,
            )}
            webStyle={{ background: 'transparent', border: 'none', padding: 0 }}
          />
        )
      )}
      {leading && (
        <Box as="div" className={cm.cn(cm.shrink0, classNames?.leading)}>
          {leading}
        </Box>
      )}
      {showTextColumn && (
        <Box as="div" className={cm.cn(cm.flex1, cm.stack(0 as const))}>
          <Box
            as="div"
            id={hasOpenTarget ? nameId : undefined}
            className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), classNames?.title)}
          >
            {title}
          </Box>
          {subtitle && (
            <Box as="div" className={cm.cn(cm.textSize('sm'), classNames?.subtitle)}>
              {subtitle}
            </Box>
          )}
          {metadata && (
            <Box as="div" className={cm.cn(cm.textSize('xs'), classNames?.metadata)}>
              {metadata}
            </Box>
          )}
        </Box>
      )}
      {(toggle || actions) && (
        <Box as="div" className={cm.cn(cm.shrink0, cm.position('relative'), classNames?.actions)}>
          {toggle && <OptimisticToggleButton {...toggle} />}
          {actions}
        </Box>
      )}
      {children}
    </Box>
  )
}
