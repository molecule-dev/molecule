import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import type { KpiTrendDirection } from './KpiCard.js'

/** Props for {@link KpiCardTrend}. */
export interface KpiCardTrendProps {
  /** Numeric delta to display (e.g. 12.3 for +12.3%). Sign drives direction when `direction` omitted. */
  delta: number
  /**
   * Explicit direction override. When omitted, derived from the sign of `delta`
   * (0 = flat, >0 = up, <0 = down).
   */
  direction?: KpiTrendDirection
  /** Suffix appended to the delta. Defaults to `'%'`. */
  suffix?: string
  /** Extra classes. */
  className?: string
  /** Content after the arrow and delta. */
  children?: ReactNode
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Tiny arrow + delta% rendered inside a `<KpiCard>`'s trend slot.
 * The `direction` only picks the arrow glyph — no color is applied; pass a
 * semantic text color via `className` for red/green deltas.
 * @param props - Component props (see {@link KpiCardTrendProps}).
 */
export function KpiCardTrend({
  delta,
  direction,
  suffix = '%',
  className,
  children,
  dataMolId,
}: KpiCardTrendProps): JSX.Element {
  const cm = getClassMap()
  const dir: KpiTrendDirection = direction ?? (delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat')
  const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '–'
  return (
    <Box
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'xs' }),
        cm.textSize('sm'),
        cm.fontWeight('semibold'),
        className,
      )}
    >
      <Text as="span" aria-hidden>
        {arrow}
      </Text>
      <Text as="span">
        {Math.abs(delta)}
        {suffix}
      </Text>
      {children}
    </Box>
  )
}
