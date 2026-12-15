/**
 * Solid table top-chrome toolbar.
 *
 * Solid counterpart of `@molecule/app-data-table-ui-react`'s `TableToolbar` — the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @module
 */

import { type JSX, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type { TableToolbarGroupProps, TableToolbarProps, TableToolbarRowProps } from './types.js'

/**
 * Horizontal top-bar row for a composed {@link TableToolbar}.
 *
 * @param props - Component props (see {@link TableToolbarRowProps}).
 * @returns The rendered toolbar row.
 */
export function TableToolbarRow(props: TableToolbarRowProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Inline group of controls for a composed {@link TableToolbar}.
 *
 * @param props - Component props (see {@link TableToolbarGroupProps}).
 * @returns The rendered toolbar group.
 */
export function TableToolbarGroup(props: TableToolbarGroupProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Table top-chrome row with left/right slots and an optional bottom sub-row for
 * active filter chips or tabs. Sits above the table.
 *
 * @param props - Component props (see {@link TableToolbarProps}).
 * @returns The rendered toolbar.
 */
export function TableToolbar(props: TableToolbarProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div class={cm.cn(cm.stack(2), props.className)}>
      <ResolveNode node={props.left}>
        {(left, hasLeft) => (
          <ResolveNode node={props.right}>
            {(right, hasRight) => (
              <ResolveNode node={props.children}>
                {(children, hasChildren) => (
                  <>
                    <Show when={hasLeft() || hasRight() || !hasChildren()}>
                      <div
                        class={cm.flex({
                          justify: 'between',
                          align: 'center',
                          gap: 'sm',
                          wrap: 'wrap',
                        })}
                      >
                        <div class={cm.flex({ align: 'center', gap: 'sm' })}>{left()}</div>
                        <div class={cm.flex({ align: 'center', gap: 'sm' })}>{right()}</div>
                      </div>
                    </Show>
                    {props.below}
                    {children()}
                  </>
                )}
              </ResolveNode>
            )}
          </ResolveNode>
        )}
      </ResolveNode>
    </div>
  )
}
