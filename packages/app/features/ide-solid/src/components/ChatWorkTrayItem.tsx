/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 *
 * Solid counterpart of `@molecule/app-ide-react`'s `ChatWorkTrayItem`.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { createEffect, onCleanup, type ParentProps, useContext } from 'solid-js'

import { BodyPortal } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import { ChatWorkTrayContext } from '../parts/WorkCard.jsx'

/** Props for {@link ChatWorkTrayItem}. */
export interface ChatWorkTrayItemProps extends ParentProps {
  /** Chip or status control rendered inside the chat work tray above the composer. */
  children?: JSX.Element
  /** Additional classes applied to the item wrapper. */
  className?: string
}

/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 *
 * @param props - Component props.
 * @returns The portaled work-tray item, or nothing while the tray is hidden.
 */
export function ChatWorkTrayItem(props: ChatWorkTrayItemProps = {}): JSX.Element {
  const cm = getClassMap()
  const host = useContext(ChatWorkTrayContext)

  createEffect(() => {
    if (!host) return
    onCleanup(host.registerItem())
  })

  const renderContent = (): JSX.Element => (
    <span
      data-mol-id="chat-work-tray-item"
      class={cm.cn(props.className) || undefined}
      style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'flex-shrink': '0' }}
    >
      {props.children}
    </span>
  )

  if (!host) return renderContent()
  return <BodyPortal mount={host.trayEl()}>{renderContent()}</BodyPortal>
}
