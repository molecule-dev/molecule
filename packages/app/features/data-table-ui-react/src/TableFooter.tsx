import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link TableFooter}. */
export interface TableFooterProps {
  /** Left slot — typically a summary line ("5 rows selected"). */
  left?: ReactNode
  /** Right slot — typically `<PaginationBar>`. */
  right?: ReactNode
  /** Custom footer content when composing freely without `left`/`right` slots. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Footer bar rendered below an `<Table>`. Pass a pagination bar in `right`, or
 * compose freely with `children`.
 * @param props - Component props (see {@link TableFooterProps}).
 */
export function TableFooter({
  left: leftProp,
  right: rightProp,
  children: childrenProp,
  className,
}: TableFooterProps): JSX.Element {
  const left = slot(leftProp)
  const right = slot(rightProp)
  const children = slot(childrenProp)
  const cm = getClassMap()
  const hasLegacy = left !== undefined || right !== undefined
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ justify: 'between', align: 'center', gap: 'sm', wrap: 'wrap' }),
        cm.sp('pt', 3),
        className,
      )}
    >
      {(hasLegacy || children === undefined) && (
        <>
          <Box as="div">{left}</Box>
          <Box as="div">{right}</Box>
        </>
      )}
      {children}
    </Box>
  )
}
