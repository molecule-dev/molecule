import type { ReactElement, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

import { TimelineEvent } from './TimelineEvent.js'
import type { TimelineEventData } from './types.js'

/** Props for the {@link Timeline} component. */
export interface TimelineProps {
  events: TimelineEventData[]
  /** Optional renderer for date separators between consecutive events. */
  renderDateSeparator?: (event: TimelineEventData, prev?: TimelineEventData) => ReactNode
  /** Rendered when there are no events. */
  emptyState?: ReactNode
  /** Optional custom content rendered inside the timeline container. */
  children?: ReactNode
  /** Extra classes on the outer wrapper. */
  className?: string
}

/**
 * Vertical chronological list of events. Each event renders with a
 * marker + connector on the left (`<TimelineEvent>`). Optional date
 * separators can be inserted by returning a node from `renderDateSeparator`.
 * @param props - Component props (see {@link TimelineProps}).
 */
export function Timeline({
  events,
  renderDateSeparator,
  emptyState,
  children,
  className,
}: TimelineProps): ReactElement {
  const cm = getClassMap()
  if (events.length === 0 && emptyState) return <>{emptyState}</>
  return (
    <Box as="div" className={cm.cn(cm.stack(0 as const), className)}>
      {events.map((event, i) => {
        const prev = i > 0 ? events[i - 1] : undefined
        const separator = renderDateSeparator?.(event, prev)
        return (
          <Box as="div" key={event.id}>
            {separator}
            <TimelineEvent event={event} isLast={i === events.length - 1} />
          </Box>
        )
      })}
      {children}
    </Box>
  )
}
