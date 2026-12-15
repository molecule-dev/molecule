import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link TableToolbar}. */
export interface TableToolbarProps {
  /** Left-aligned content — usually a title or a results count. */
  left?: ReactNode
  /** Right-aligned actions — search input, filter button, export, etc. */
  right?: ReactNode
  /** Optional full-width filter / chip row rendered below the main row. */
  below?: ReactNode
  /** Composed toolbar content (e.g. {@link TableToolbarRow}, {@link TableToolbarGroup}, or filter rows). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link TableToolbarRow}. */
export interface TableToolbarRowProps {
  /** Toolbar row content (e.g. {@link TableToolbarGroup} items). */
  children?: ReactNode
  /** Extra classes on the row container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link TableToolbarGroup}. */
export interface TableToolbarGroupProps {
  /** Grouped controls (heading, search, filter buttons). */
  children?: ReactNode
  /** Extra classes on the group container. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Horizontal top-bar row for a composed {@link TableToolbar}.
 * @param props - Component props (see {@link TableToolbarRowProps}).
 */
export function TableToolbarRow({
  children,
  className,
  dataMolId,
}: TableToolbarRowProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
        className,
      )}
    >
      {children}
    </Box>
  )
}

/**
 * Inline group of controls for a composed {@link TableToolbar}.
 * @param props - Component props (see {@link TableToolbarGroupProps}).
 */
export function TableToolbarGroup({
  children,
  className,
  dataMolId,
}: TableToolbarGroupProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Table top-chrome row with left/right slots and an optional bottom
 * sub-row for active filter chips or tabs. Sits above an `<Table>`
 * from `@molecule/app-ui-react`.
 * @param props - Component props (see {@link TableToolbarProps}).
 */
export function TableToolbar({
  left: leftProp,
  right: rightProp,
  below,
  children: childrenProp,
  className,
}: TableToolbarProps): JSX.Element {
  const left = slot(leftProp)
  const right = slot(rightProp)
  const children = slot(childrenProp)
  const cm = getClassMap()
  const hasLegacy = left !== undefined || right !== undefined
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)}>
      {(hasLegacy || children === undefined) && (
        <Box
          as="div"
          className={cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' })}
        >
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {left}
          </Box>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
            {right}
          </Box>
        </Box>
      )}
      {below}
      {children}
    </Box>
  )
}
