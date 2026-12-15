import { Fragment, isValidElement, type JSX, type ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link LeaderboardList}. */
export interface LeaderboardListProps {
  /** Pre-rendered rows or an arrangement of leaderboard list regions. */
  children?: ReactNode
  /** Optional title above the list. */
  title?: ReactNode
  /** Optional period selector / actions row. */
  actions?: ReactNode
  /** Optional empty state. */
  emptyState?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Container above a stack of `<LeaderboardRow>`s — header + actions +
 * scrollable list. Doesn't itself render rank logic; pair with
 * `<LeaderboardRow>` from `@molecule/app-leaderboard-row-react`.
 * @param props - Component props (see {@link LeaderboardListProps}).
 */
export function LeaderboardList({
  children,
  title: titleProp,
  actions,
  emptyState,
  className,
}: LeaderboardListProps): JSX.Element {
  const title = slot(titleProp)
  const cm = getClassMap()
  const childCount = Array.isArray(children) ? children.length : children ? 1 : 0
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)}>
      {(title || actions) && (
        <LeaderboardListHeader>
          {title && <LeaderboardListTitle>{title}</LeaderboardListTitle>}
          {actions}
        </LeaderboardListHeader>
      )}
      {childCount === 0 ? (
        emptyState
      ) : hasRegion(children) ? (
        children
      ) : (
        <LeaderboardListBody>{children}</LeaderboardListBody>
      )}
    </Box>
  )
}

interface RegionProps {
  /** Content of the region. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Stable element identifier. */
  dataMolId?: string
}

/** Props for {@link LeaderboardListHeader}. */
export interface LeaderboardListHeaderProps extends RegionProps {}

/** Props for {@link LeaderboardListTitle}. */
export interface LeaderboardListTitleProps extends RegionProps {}

/** Props for {@link LeaderboardListActions}. */
export interface LeaderboardListActionsProps extends RegionProps {}

/** Props for {@link LeaderboardListBody}. */
export interface LeaderboardListBodyProps extends RegionProps {}

/** Props for {@link LeaderboardListEmptyState}. */
export interface LeaderboardListEmptyStateProps extends RegionProps {}

/**
 * Places leaderboard title and actions in a header row.
 * @param props - The header content and attributes.
 * @returns The leaderboard header.
 */
export function LeaderboardListHeader({
  children,
  className,
  dataMolId,
}: LeaderboardListHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="header"
      className={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Renders the leaderboard heading.
 * @param props - The title content and attributes.
 * @returns The leaderboard heading.
 */
export function LeaderboardListTitle({
  children,
  className,
  dataMolId,
}: LeaderboardListTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Groups leaderboard controls inside a header.
 * @param props - The action content and attributes.
 * @returns The action group.
 */
export function LeaderboardListActions({
  children,
  className,
  dataMolId,
}: LeaderboardListActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Stacks leaderboard rows.
 * @param props - The list content and attributes.
 * @returns The row stack.
 */
export function LeaderboardListBody({
  children,
  className,
  dataMolId,
}: LeaderboardListBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(1), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Places caller-selected empty content in a composed leaderboard.
 * @param props - The empty content and attributes.
 * @returns The empty state region.
 */
export function LeaderboardListEmptyState({
  children,
  className,
  dataMolId,
}: LeaderboardListEmptyStateProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

const regions: ReadonlySet<unknown> = new Set([
  LeaderboardListHeader,
  LeaderboardListTitle,
  LeaderboardListActions,
  LeaderboardListBody,
  LeaderboardListEmptyState,
])

/**
 * Checks for a compound region among the direct children, including fragments.
 * @param node - The root list's default content.
 * @returns Whether the caller has arranged the list's regions.
 */
function hasRegion(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(hasRegion)
  if (!isValidElement<{ children?: ReactNode }>(node)) return false
  if (node.type === Fragment) return hasRegion(node.props.children)
  return regions.has(node.type)
}
