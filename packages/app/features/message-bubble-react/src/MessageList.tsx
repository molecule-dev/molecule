import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

import { MessageBubble } from './MessageBubble.js'
import type { MessageData } from './types.js'

/** Props for {@link MessageList}. */
export interface MessageListProps {
  /** Composable children rendered inside the message list container. */
  children?: ReactNode
  /** Messages to render (optional when composing with `children`). */
  messages?: MessageData[]
  /** When provided, viewer-authored messages flip alignment to the right. */
  selfAuthorId?: string
  /** Optional date separator renderer (receives the current message). */
  renderDateSeparator?: (message: MessageData, i: number) => ReactNode
  /** Empty-state node when `messages` is empty. */
  emptyState?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Vertical list of `<MessageBubble>`s with optional date separators.
 * @param props - Component props (see {@link MessageListProps}).
 */
export function MessageList({
  children,
  messages = [],
  selfAuthorId,
  renderDateSeparator,
  emptyState,
  className,
}: MessageListProps): JSX.Element {
  const cm = getClassMap()
  const hasChildren = slot(children) != null
  if (messages.length === 0 && emptyState && !hasChildren) return <>{emptyState}</>
  return (
    <Box as="div" className={cm.cn(cm.stack(3), className)}>
      {messages.map((m, i) => (
        <Box as="div" key={m.id} className={cm.stack(2)}>
          {renderDateSeparator?.(m, i)}
          <MessageBubble message={m} isSelf={m.author.id === selfAuthorId} />
        </Box>
      ))}
      {children}
    </Box>
  )
}
