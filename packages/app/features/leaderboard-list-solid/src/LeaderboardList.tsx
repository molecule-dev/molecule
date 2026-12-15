/**
 * Solid leaderboard list container: header row (title + actions) above a
 * stack of rows.
 *
 * Solid counterpart of `@molecule/app-leaderboard-list-react`'s
 * `LeaderboardList` — the same props (React names), the same DOM for the same
 * input.
 *
 * @module
 */

import { type Component, createMemo } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import { ResolveNode, resolveNode } from '@molecule/app-solid'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'

import type {
  LeaderboardListActionsProps,
  LeaderboardListBodyProps,
  LeaderboardListEmptyStateProps,
  LeaderboardListHeaderProps,
  LeaderboardListProps,
  LeaderboardListTitleProps,
} from './types.js'

/**
 * Container above a stack of rows — header + actions + the list. Doesn't
 * itself render rank logic; pair with `<LeaderboardRow>` from
 * `@molecule/app-leaderboard-row-react` (or your own rows).
 *
 * The `emptyState` renders only when `children` is empty or absent; map your
 * entries directly (as in the example) so the empty case is detectable.
 *
 * @param props - Component props (see {@link LeaderboardListProps}).
 * @returns The rendered leaderboard list.
 */
export const LeaderboardList: Component<LeaderboardListProps> = (props) => {
  const cm = getClassMap()
  // Resolve lists and conditionals once so the rendered rows and the empty check stay in sync.
  const resolved = resolveNode(() => props.children)
  const rows = createMemo(() => resolved.toArray())
  const hasRegion = (): boolean =>
    rows().some((node) => typeof node === 'object' && node !== null && regionNodes.has(node))
  return (
    <Dynamic component="div" class={cm.cn(cm.stack(2), props.className)}>
      <ResolveNode node={props.title}>
        {(title, hasTitle) => (
          // React reads `actions` as a plain node (`actions &&`), so an empty list still opens the
          // header; `actions()` keeps that truthiness. Read inside JSX, so the header follows both.
          <ResolveNode node={props.actions}>
            {(actions) => (
              <>
                {(hasTitle() || actions()) && (
                  <LeaderboardListHeader>
                    {hasTitle() && <LeaderboardListTitle>{title()}</LeaderboardListTitle>}
                    {actions()}
                  </LeaderboardListHeader>
                )}
              </>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
      {rows().length === 0 ? (
        props.emptyState
      ) : hasRegion() ? (
        resolved()
      ) : (
        <LeaderboardListBody>{resolved()}</LeaderboardListBody>
      )}
    </Dynamic>
  )
}

// Solid resolves a child component to its output, so record the actual region nodes at creation.
const regionNodes = new WeakSet<object>()

interface RegionProps extends LeaderboardListHeaderProps {
  tag: 'header' | 'h3' | 'div'
  defaultClasses?: (cm: UIClassMap) => string
}

const Region: Component<RegionProps> = (props) => {
  const cm = getClassMap()
  const rendered = (
    <Dynamic
      component={props.tag}
      ref={(node: HTMLElement) => {
        regionNodes.add(node)
      }}
      class={cm.cn(props.defaultClasses?.(cm), props.className)}
      data-mol-id={props.dataMolId}
    >
      {props.children}
    </Dynamic>
  )
  // On the server Dynamic returns an SSR node directly and does not invoke its ref.
  if (typeof rendered === 'object' && rendered !== null) regionNodes.add(rendered)
  return rendered
}

/** Places leaderboard title and actions in a header row. */
export const LeaderboardListHeader: Component<LeaderboardListHeaderProps> = (props) => (
  <Region
    tag="header"
    defaultClasses={(cm) => cm.flex({ align: 'center', justify: 'between', gap: 'sm' })}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </Region>
)

/** Renders the leaderboard heading. */
export const LeaderboardListTitle: Component<LeaderboardListTitleProps> = (props) => (
  <Region
    tag="h3"
    defaultClasses={(cm) => cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </Region>
)

/** Groups leaderboard controls inside a header. */
export const LeaderboardListActions: Component<LeaderboardListActionsProps> = (props) => (
  <Region tag="div" className={props.className} dataMolId={props.dataMolId}>
    {props.children}
  </Region>
)

/** Stacks leaderboard rows. */
export const LeaderboardListBody: Component<LeaderboardListBodyProps> = (props) => (
  <Region
    tag="div"
    defaultClasses={(cm) => cm.stack(1)}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </Region>
)

/** Places caller-selected empty content in a composed leaderboard. */
export const LeaderboardListEmptyState: Component<LeaderboardListEmptyStateProps> = (props) => (
  <Region tag="div" className={props.className} dataMolId={props.dataMolId}>
    {props.children}
  </Region>
)
