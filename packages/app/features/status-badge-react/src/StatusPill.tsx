import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

import type { StatusKind } from './StatusBadge.js'

/** Props for the {@link StatusPill} component. */
export interface StatusPillProps {
  /** Semantic kind. */
  kind?: StatusKind
  /** Pill label. */
  children: ReactNode
  /** Render a leading dot indicator. Defaults to true. */
  dot?: boolean
  /** Extra classes. */
  className?: string
}

/**
 * Rounded status pill with an optional leading colored dot. The pill has
 * NO background surface of its own — only the dot carries color — so add
 * a surface via `className` if you need a filled pill. The `neutral` dot
 * takes the theme's outline colour, so it is visible where the theme
 * defines that colour.
 * @param props - Component props (see {@link StatusPillProps}).
 */
export function StatusPill({
  kind = 'neutral',
  children,
  dot = true,
  className,
}: StatusPillProps): JSX.Element {
  const cm = getClassMap()
  /** The dot's fill for a kind, as the ClassMap gives it: a tone's solid colour or the outline colour. */
  const dotColor = (kind: StatusKind): string =>
    kind === 'neutral' ? cm.statusDotNeutral : cm.bgTone(kind)
  return (
    <Box
      as="span"
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'xs' }),
        cm.sp('px', 3),
        cm.sp('py', 1),
        cm.roundedFull,
        cm.textSize('xs'),
        cm.fontWeight('medium'),
        className,
      )}
    >
      {dot && (
        <Box
          as="span"
          className={cm.cn(cm.w(2), cm.h(2), cm.roundedFull, dotColor(kind))}
          aria-hidden
        />
      )}
      {children}
    </Box>
  )
}
