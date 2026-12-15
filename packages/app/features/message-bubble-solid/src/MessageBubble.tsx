import { type Component, type JSX, Show } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'
import { Avatar } from '@molecule/app-ui-solid'

import { MessageMeta } from './MessageMeta.jsx'
import type { MessageBubbleProps } from './types.js'

/**
 * One message in a chat thread — avatar, author/timestamp row, body, plus
 * optional attachments/reactions/thread indicator passed in via
 * `message.attachments` / `message.reactions` / `message.thread`.
 *
 * `isSelf` flips the row direction so the viewer's own messages appear on
 * the right — no bubble background/tint is applied; style the body via
 * `className` if you want classic chat bubbles.
 *
 * This is the Solid counterpart of `@molecule/app-message-bubble-react`: the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @param props - Component props (see {@link MessageBubbleProps}).
 * @returns The rendered message bubble.
 */
export const MessageBubble: Component<MessageBubbleProps> = (props): JSX.Element => {
  const cm = getClassMap()
  const showMeta = (): boolean => props.showMeta ?? true
  return (
    <article
      class={cm.cn(
        cm.flex({
          align: 'start',
          gap: 'sm',
          direction: props.isSelf ? 'row-reverse' : 'row',
        }),
        props.className,
      )}
    >
      <Show when={props.message} fallback={props.children}>
        {(message) => (
          <>
            <div class={cm.shrink0}>
              <Avatar
                src={message().author.avatarSrc}
                alt={message().author.name}
                name={message().author.name}
                size="sm"
              />
            </div>
            <div class={cm.cn(cm.flex1, cm.stack(1))}>
              {showMeta() ? (
                <MessageMeta author={message().author.name} timestamp={message().timestamp} />
              ) : null}
              <div class={cm.cn(cm.sp('p', 3))}>{message().body}</div>
              {message().attachments ? (
                <div class={cm.sp('mt', 1)}>{message().attachments}</div>
              ) : null}
              {message().reactions ? <div class={cm.sp('mt', 1)}>{message().reactions}</div> : null}
              {message().thread ? <div class={cm.sp('mt', 1)}>{message().thread}</div> : null}
              {props.children}
            </div>
          </>
        )}
      </Show>
    </article>
  )
}
