import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

import { MessageMeta } from './MessageMeta.js'
import type { MessageData } from './types.js'

/** Props for {@link MessageBubble}. */
export interface MessageBubbleProps {
  /** Composable children rendered inside the bubble (below message content, or directly when `message` is omitted). */
  children?: ReactNode
  /** Message data (optional when composing directly with `children`). */
  message?: MessageData
  /** Whether the current viewer is the message author (affects alignment + accent). */
  isSelf?: boolean
  /** Render the author row (avatar + name + time). Defaults to true. */
  showMeta?: boolean
  /** Extra classes. */
  className?: string
}

/**
 * One message in a chat thread — avatar, author/timestamp row, body,
 * plus optional attachments/reactions/thread indicator passed in via
 * `message.attachments` / `message.reactions` / `message.thread`.
 *
 * `isSelf` flips the row direction so the viewer's own messages appear on
 * the right — no bubble background/tint is applied; style the body via
 * `className` if you want classic chat bubbles.
 * @param props - Component props (see {@link MessageBubbleProps}).
 */
export function MessageBubble({
  children,
  message,
  isSelf,
  showMeta = true,
  className,
}: MessageBubbleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="article"
      className={cm.cn(
        cm.flex({ align: 'start', gap: 'sm', direction: isSelf ? 'row-reverse' : 'row' }),
        className,
      )}
    >
      {message ? (
        <>
          <Box as="div" className={cm.shrink0}>
            <Avatar
              src={message.author.avatarSrc}
              alt={message.author.name}
              name={message.author.name}
              size="sm"
            />
          </Box>
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(1 as const))}>
            {showMeta && <MessageMeta author={message.author.name} timestamp={message.timestamp} />}
            <Box as="div" className={cm.cn(cm.sp('p', 3))}>
              {message.body}
            </Box>
            {message.attachments && (
              <Box as="div" className={cm.sp('mt', 1)}>
                {message.attachments}
              </Box>
            )}
            {message.reactions && (
              <Box as="div" className={cm.sp('mt', 1)}>
                {message.reactions}
              </Box>
            )}
            {message.thread && (
              <Box as="div" className={cm.sp('mt', 1)}>
                {message.thread}
              </Box>
            )}
            {children}
          </Box>
        </>
      ) : (
        children
      )}
    </Box>
  )
}
