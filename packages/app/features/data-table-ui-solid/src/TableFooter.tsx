/**
 * Solid table footer bar.
 *
 * Solid counterpart of `@molecule/app-data-table-ui-react`'s `TableFooter` — the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @module
 */

import { type JSX, Show } from 'solid-js'

import { ResolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import type { TableFooterProps } from './types.js'

/**
 * Footer bar rendered below a table. Pass a pagination bar in `right`, or
 * compose freely with `children`.
 *
 * @param props - Component props (see {@link TableFooterProps}).
 * @returns The rendered footer.
 */
export function TableFooter(props: TableFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <div
      class={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
        cm.sp('pt', 3),
        props.className,
      )}
    >
      <ResolveNode node={props.left}>
        {(left, hasLeft) => (
          <ResolveNode node={props.right}>
            {(right, hasRight) => (
              <ResolveNode node={props.children}>
                {(children, hasChildren) => (
                  <>
                    <Show when={hasLeft() || hasRight() || !hasChildren()}>
                      <div>{left()}</div>
                      <div>{right()}</div>
                    </Show>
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
