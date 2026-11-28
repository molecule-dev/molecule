/**
 * Box: a container element.
 *
 * @module
 */

import {
  createElement,
  forwardRef,
  type PointerEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from 'react'

import { setDragPassthrough } from '@molecule/app-pointer-events-dom'
import type { BoxProps, ElementHandle, KitMouseEvent } from '@molecule/app-ui'

import { mergeRefs } from '../utilities/mergeRefs.js'
import { useWebDrag } from './drag.js'
import { useWebHover } from './hover.js'
import { pasteHandler } from './paste.js'
import { useElementRef } from './ref.js'
import { webElementAttributes } from './style.js'
import type { ElementNode } from './types.js'

interface WebDivPointer {
  /** Observes the actual React event. Return false to decline this host's kit gesture. */
  down?(event: PointerEvent<HTMLDivElement>): boolean | void
  /** Observes a React release after the kit has finished the captured contact. */
  up?(event: PointerEvent<HTMLDivElement>): void
}

type ReactBoxProps = BoxProps<ElementNode> &
  ({ webPointer?: undefined } | { as: 'div'; webPointer: WebDivPointer })

/**
 * A container: renders exactly its `as` tag (`<Box as="ul">` is a `<ul>`) with the props given.
 * On React Native it is a `View`. Text goes in a {@link Text}.
 *
 * @param props - See {@link BoxProps}.
 * @param ref - The element rendered by `as`.
 * @returns The element.
 */
export const Box = forwardRef<ElementHandle, ReactBoxProps>(function Box(
  {
    as,
    children,
    drag,
    zoom,
    webPointer,
    passDragToParent,
    onPressOutside,
    secondaryAction,
    accessibilityGroup: _accessibilityGroup,
    ...props
  },
  ref,
): ReactElement {
  const { hidden, onDoubleClick, onMouseEnter, onMouseLeave, onPasteText, onTouchStart } = props
  const node = useRef<HTMLElement>(null)
  const passthrough = useRef<HTMLElement>(null)
  const forward = useElementRef<HTMLElement>(ref)
  const setNode = useMemo(() => mergeRefs(node, forward), [forward])
  const attachPassthrough = useCallback(
    (element: HTMLElement | null): void => {
      if (passthrough.current && passthrough.current !== element) {
        setDragPassthrough(passthrough.current, false)
      }
      passthrough.current = element
      if (element) setDragPassthrough(element)
      if (onPressOutside) setNode(element)
      else forward?.(element)
    },
    [onPressOutside, setNode, forward],
  )
  const gesture = useWebDrag(
    hidden ? {} : { drag, zoom },
    passDragToParent ? attachPassthrough : onPressOutside ? setNode : forward,
    as,
  )
  const hover = useWebHover<HTMLElement>({ onMouseEnter, onMouseLeave })
  useEffect(() => {
    const element = node.current
    const ownerDocument = element?.ownerDocument
    const ownerWindow = ownerDocument?.defaultView
    if (hidden || !onPressOutside || !element || !ownerDocument || !ownerWindow) return
    const dismiss = (event: MouseEvent): void => {
      if (event.target instanceof ownerWindow.Node && !element.contains(event.target)) {
        onPressOutside()
      }
    }
    ownerDocument.addEventListener('mousedown', dismiss)
    return () => ownerDocument.removeEventListener('mousedown', dismiss)
  }, [as, hidden, onPressOutside])
  return createElement(
    as,
    webElementAttributes(
      props,
      {
        ...hover,
        ...gesture,
        ...(webPointer && {
          onPointerDown: (event: PointerEvent<HTMLDivElement>): void => {
            if (webPointer.down?.(event) !== false) gesture.onPointerDown?.(event)
          },
          onPointerUp: webPointer.up,
        }),
        onTouchStart: onTouchStart ? () => onTouchStart() : undefined,
        onDoubleClick: secondaryAction
          ? (event: KitMouseEvent): void => {
              onDoubleClick?.(event)
              if (!event.defaultPrevented) secondaryAction.run()
            }
          : onDoubleClick,
        onPaste: pasteHandler(onPasteText),
      },
      { onPasteText: 'onPaste' },
    ),
    children,
  )
})
