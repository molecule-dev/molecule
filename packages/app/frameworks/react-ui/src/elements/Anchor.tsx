/**
 * Anchor: a link with a literal href.
 *
 * @module
 */

import {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import type { AnchorProps, ElementHandle } from '@molecule/app-ui'

import { useElementRef } from './ref.js'
import { webElementAttributes } from './style.js'
import type { ElementNode } from './types.js'

/**
 * Renders a literal `<a href>` with the supplied props. The browser handles navigation after the
 * caller's click handler, including cancellation through `preventDefault()`.
 */
export const Anchor: ForwardRefExoticComponent<
  PropsWithoutRef<AnchorProps<ElementNode>> & RefAttributes<ElementHandle>
> = forwardRef<ElementHandle, AnchorProps<ElementNode>>(function Anchor(
  { children, ...props },
  ref,
) {
  return (
    <a {...webElementAttributes(props)} ref={useElementRef<HTMLAnchorElement>(ref)}>
      {children}
    </a>
  )
})
