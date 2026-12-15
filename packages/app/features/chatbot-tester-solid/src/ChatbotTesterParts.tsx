/**
 * Solid composable sub-components for {@link ChatbotTester}: bot-picker bar,
 * empty-state region, and error alert region.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  ChatbotTesterBotBarProps,
  ChatbotTesterEmptyStateProps,
  ChatbotTesterErrorProps,
} from './types.js'

/**
 * Top bar container for bot-selection controls in {@link ChatbotTester}.
 *
 * @param props - Component props (see {@link ChatbotTesterBotBarProps}).
 * @returns The rendered bot bar.
 */
export const ChatbotTesterBotBar: Component<ChatbotTesterBotBarProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.flex({ align: 'center' }),
        cm.sp('px', 6),
        cm.sp('py', 3),
        cm.chatbotTesterBotBar,
        props.className,
      )}
    >
      {props.children}
    </div>
  )
}

/**
 * Centered empty-state region for {@link ChatbotTester}.
 *
 * @param props - Component props (see {@link ChatbotTesterEmptyStateProps}).
 * @returns The rendered empty-state region.
 */
export const ChatbotTesterEmptyState: Component<ChatbotTesterEmptyStateProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex1, cm.flex({ align: 'center', justify: 'center' }), props.className)}
    >
      {props.children}
    </div>
  )
}

/**
 * Error alert region for {@link ChatbotTester}.
 *
 * @param props - Component props (see {@link ChatbotTesterErrorProps}).
 * @returns The rendered error alert.
 */
export const ChatbotTesterError: Component<ChatbotTesterErrorProps> = (props) => {
  const cm = getClassMap()
  return (
    <p
      role="alert"
      data-mol-id={props.dataMolId}
      class={cm.cn(
        cm.textSize('sm'),
        cm.sp('px', 6),
        cm.sp('py', 2),
        cm.textError,
        props.className,
      )}
    >
      {props.children}
    </p>
  )
}
