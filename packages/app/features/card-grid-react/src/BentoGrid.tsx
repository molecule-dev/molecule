import type { ReactElement, ReactNode } from 'react'

import { getClassMap, type WebStyle } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Data descriptor for a single cell in a BentoGrid layout. */
export interface BentoItem {
  /** Unique item identifier (React key). */
  id: string
  /** Card content. */
  content: ReactNode
  /** CSS grid-column-span (1-12). Defaults to 4. */
  colSpan?: number
  /** CSS grid-row-span (1-6). Defaults to 1. */
  rowSpan?: number
  /** Named grid-area when using `areas` layout. */
  area?: string
}

/** Props for {@link BentoGrid}. */
export interface BentoGridProps {
  /** Items to render. */
  items: BentoItem[]
  /**
   * Optional `grid-template-areas` string (e.g. `'a a b' 'c d d'`). When
   * provided, each `BentoItem.area` must match a token in the template.
   */
  areas?: string
  /** Default column count when `areas` is absent. Defaults to 12. */
  columns?: number
  /** Gap between items. */
  gap?: 'xs' | 'sm' | 'md' | 'lg'
  /** Extra classes. */
  className?: string
  /** Optional custom children rendered inside the bento grid after the items. */
  children?: ReactNode
}

/**
 * Bento-style grid — items span multiple cells for a magazine / dashboard
 * layout. Works in two modes: (a) col/row-span driven, (b) named-areas
 * driven via the `areas` prop.
 * @param props - Component props (see {@link BentoGridProps}).
 */
export function BentoGrid({
  items,
  areas,
  columns = 12,
  gap = 'md',
  className,
  children,
}: BentoGridProps): ReactElement {
  const cm = getClassMap()
  const gridStyle: WebStyle = areas
    ? { display: 'grid', gridTemplateAreas: areas }
    : { display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
  return (
    <Box as="div" className={cm.cn(cm.grid({ gap }), className)} webStyle={gridStyle}>
      {items.map((it) => (
        <Box
          as="div"
          key={it.id}
          webStyle={
            areas
              ? { gridArea: it.area }
              : { gridColumn: `span ${it.colSpan ?? 4}`, gridRow: `span ${it.rowSpan ?? 1}` }
          }
        >
          {it.content}
        </Box>
      ))}
      {children}
    </Box>
  )
}
