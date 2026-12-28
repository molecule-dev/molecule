/**
 * Measuring an element's box.
 *
 * @module
 */

import { domElement, readOverlayBox } from '@molecule/app-overlay-dom'
import type { ElementBox, ElementHandle, ElementMeasureTarget } from '@molecule/app-ui'

/**
 * An element's box in the window. On the web it reads `getBoundingClientRect()`; on React Native
 * the native kit's `measureElement` reads `measureInWindow`.
 *
 * @param handle - The element, from its `ref`.
 * @returns Its box.
 * @throws {TypeError} When the handle is not a rendered DOM element.
 */
export function measureElement(handle: ElementHandle): Promise<ElementBox>
/**
 * Delivers the viewport bounds during the browser event. On native the host delivers them when
 * measured. Use this form when a browser callback must run during the original interaction.
 *
 * @param handle - The element, from its `ref`.
 * @param onMeasure - Receives the element's box.
 * @param target - Optionally measures the start of the registered element's content.
 */
export function measureElement(
  handle: ElementHandle,
  onMeasure: (box: ElementBox) => void,
  target?: ElementMeasureTarget,
): void
export function measureElement(
  handle: ElementHandle,
  onMeasure?: (box: ElementBox) => void,
  target: ElementMeasureTarget = 'frame',
): Promise<ElementBox> | void {
  if (onMeasure) return onMeasure(elementBox(handle, target))
  return new Promise((resolve) => resolve(elementBox(handle, target)))
}

/** Whether `node` has a direct non-whitespace text node child. */
function hasDirectText(node: Element): boolean {
  return Array.from(node.childNodes).some(
    (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
  )
}

/** Whether `child` is a non-content marker, mobile pin control/wrapper, or hidden element. */
function isIgnoredContentChild(child: Element, depth = 0): boolean {
  if (child.getAttribute('aria-hidden') === 'true') return true
  if (child.hasAttribute('hidden')) return true
  const molId = child.getAttribute('data-mol-id')
  if (molId?.startsWith('margin-notes-mark-') || molId?.startsWith('margin-notes-pin-')) return true
  if (child.hasAttribute('data-mn-mark') || child.hasAttribute('data-mn-pin')) return true
  if ('style' in child) {
    const style = (child as HTMLElement).style
    if (
      style?.position === 'absolute' ||
      style?.display === 'none' ||
      style?.visibility === 'hidden'
    ) {
      return true
    }
  }
  const view = child.ownerDocument?.defaultView
  if (view && typeof view.getComputedStyle === 'function') {
    const computed = view.getComputedStyle(child)
    if (computed.display === 'none' || computed.visibility === 'hidden') return true
  }
  if (
    depth < 64 &&
    !hasDirectText(child) &&
    child.children.length > 0 &&
    Array.from(child.children).every((grandChild) => isIgnoredContentChild(grandChild, depth + 1))
  ) {
    return true
  }
  return false
}

/**
 * Walks `container.childNodes` in DOM order to find the first visible flow
 * element, returning `null` if non-whitespace leading text appears first.
 */
function firstVisibleContentChild(container: Element): Element | null {
  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType === 3) {
      if ((node.nodeValue ?? '').trim().length > 0) return null
      continue
    }
    if (node.nodeType === 1) {
      const child = node as Element
      if (isIgnoredContentChild(child)) continue
      return child
    }
  }
  return null
}

/**
 * Finds the first real flow-content element inside a container, stopping when
 * leading direct text appears before any visible child, skipping hidden or
 * decorative markers and mobile pin controls, and descending through bare
 * wrapper divs (such as `<div dangerouslySetInnerHTML={...} />`) so
 * `content-start` measures the actual heading or paragraph top rather than
 * an outer wrapper or hidden pin.
 */
function findContentStart(element: Element): Element {
  let current: Element = element
  for (let depth = 0; depth < 64; depth++) {
    const next = firstVisibleContentChild(current)
    if (!next) break
    current = next
    const tag = next.tagName.toUpperCase()
    if (tag !== 'DIV' && tag !== 'SPAN') break
  }
  return current
}

/** Reads the rendered element's viewport box. */
function elementBox(handle: ElementHandle, target: ElementMeasureTarget): ElementBox {
  const element = domElement(handle)
  if (!element) throw new TypeError('measureElement: not a rendered element')
  const measured = target === 'content-start' ? findContentStart(element) : element
  return readOverlayBox(measured)
}
