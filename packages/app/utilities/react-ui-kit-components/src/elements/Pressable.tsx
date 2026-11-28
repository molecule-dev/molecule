/**
 * Pressable: an element the user activates.
 *
 * @module
 */

import { createElement, forwardRef, type ReactElement, useCallback } from 'react'

import { markPressTarget, setDragPassthrough } from '@molecule/app-pointer-events-dom'
import type { ElementHandle, KitMouseEvent, PressableProps } from '@molecule/app-ui'

import { useWebDrag } from './drag.js'
import { useWebHover } from './hover.js'
import { useElementRef } from './ref.js'
import { webElementAttributes } from './style.js'
import type { ElementNode } from './types.js'

/**
 * Something the user activates: renders exactly its `as` tag (`<Pressable as="button"
 * type="button">`) with its handlers. On React Native it is a `Pressable`; `onClick` fires on press
 * and a string child is drawn in a `Text`.
 *
 * @param props - See {@link PressableProps}.
 * @param ref - The element rendered by `as`.
 * @returns The element.
 */
export const Pressable = forwardRef<ElementHandle, PressableProps<ElementNode>>(function Pressable(
  { as, children, drag, zoom, passDragToParent, secondaryAction, ...props },
  ref,
): ReactElement {
  const forward = useElementRef<HTMLElement>(ref)
  const setNode = useCallback(
    (element: HTMLElement | null): void => {
      if (element) {
        markPressTarget(element)
        setDragPassthrough(element, passDragToParent ?? false)
      }
      forward?.(element)
    },
    [forward, passDragToParent],
  )
  const gesture = useWebDrag(props.disabled ? {} : { drag, zoom }, setNode, as)
  const hover = useWebHover<HTMLElement>(props)
  return createElement(
    as,
    webElementAttributes(props, {
      ...hover,
      ...gesture,
      onDoubleClick: secondaryAction
        ? (event: KitMouseEvent): void => {
            props.onDoubleClick?.(event)
            if (!props.disabled && !event.defaultPrevented) secondaryAction.run()
          }
        : props.onDoubleClick,
    }),
    children,
  )
})
