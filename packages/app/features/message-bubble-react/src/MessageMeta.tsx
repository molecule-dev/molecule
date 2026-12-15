import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link MessageMeta}. */
export interface MessageMetaProps {
  /** Composable children rendered inside the metadata row. */
  children?: ReactNode
  /** Author display name (optional when composing with `children`). */
  author?: ReactNode
  /** Timestamp display (optional when composing with `children`). */
  timestamp?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Small `[author · timestamp]` row rendered above a message body. Broken
 * out so apps can reuse it in notification rows, quote blocks, etc.
 * @param props - Component props (see {@link MessageMetaProps}).
 */
export function MessageMeta({
  children,
  author,
  timestamp,
  className,
}: MessageMetaProps): JSX.Element {
  const cm = getClassMap()
  const hasChildren = slot(children) != null
  const showLegacy = !hasChildren || author !== undefined || timestamp !== undefined
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'baseline', gap: 'sm' }), cm.textSize('xs'), className)}
    >
      {showLegacy && (
        <>
          <Box as="span" className={cm.fontWeight('semibold')}>
            {author}
          </Box>
          <Box as="span">{timestamp}</Box>
        </>
      )}
      {children}
    </Box>
  )
}
