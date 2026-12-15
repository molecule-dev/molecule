/**
 * Solid composable sub-components for {@link NoteCard}: title, body, footer,
 * meta, and actions.
 *
 * @module
 */

import type { Component } from 'solid-js'

import { getClassMap } from '@molecule/app-ui'

import type {
  NoteCardActionsProps,
  NoteCardBodyProps,
  NoteCardFooterProps,
  NoteCardMetaProps,
  NoteCardTitleProps,
} from './types.js'

/**
 * Title heading for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardTitleProps}).
 * @returns The rendered title heading.
 */
export const NoteCardTitle: Component<NoteCardTitleProps> = (props) => {
  const cm = getClassMap()
  return (
    <h3
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), props.className)}
    >
      {props.children}
    </h3>
  )
}

/**
 * Pre-wrapped body region for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardBodyProps}).
 * @returns The rendered body container.
 */
export const NoteCardBody: Component<NoteCardBodyProps> = (props) => {
  const cm = getClassMap()
  return (
    <div
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.textSize('sm'), props.className)}
      style={{ 'white-space': 'pre-wrap' }}
    >
      {props.children}
    </div>
  )
}

/**
 * Footer row for composing a {@link NoteCard}.
 *
 * @param props - Component props (see {@link NoteCardFooterProps}).
 * @returns The rendered footer row.
 */
export const NoteCardFooter: Component<NoteCardFooterProps> = (props) => {
  const cm = getClassMap()
  return (
    <footer
      data-mol-id={props.dataMolId}
      class={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), props.className)}
    >
      {props.children}
    </footer>
  )
}

/**
 * Compact metadata label for composing a {@link NoteCardFooter}.
 *
 * @param props - Component props (see {@link NoteCardMetaProps}).
 * @returns The rendered metadata span.
 */
export const NoteCardMeta: Component<NoteCardMetaProps> = (props) => {
  const cm = getClassMap()
  return (
    <span data-mol-id={props.dataMolId} class={cm.cn(cm.textSize('xs'), props.className)}>
      {props.children}
    </span>
  )
}

/**
 * Interactive actions container positioned above a clickable {@link NoteCard}'s
 * overlay button.
 *
 * @param props - Component props (see {@link NoteCardActionsProps}).
 * @returns The rendered actions wrapper.
 */
export const NoteCardActions: Component<NoteCardActionsProps> = (props) => {
  const cm = getClassMap()
  return (
    <div data-mol-id={props.dataMolId} class={cm.cn(cm.position('relative'), props.className)}>
      {props.children}
    </div>
  )
}
