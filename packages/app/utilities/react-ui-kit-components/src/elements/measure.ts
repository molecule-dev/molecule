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

/**
 * Finds the first real flow-content element inside a container, skipping
 * decorative/absolute markers (such as margin marks) and descending through
 * bare wrapper divs (such as `<div dangerouslySetInnerHTML={...} />`) so
 * `content-start` measures the actual heading or paragraph top rather than
 * an outer wrapper or decorative dot.
 */
function findContentStart(element: Element): Element {
  let current: Element = element
  for (let depth = 0; depth < 6; depth++) {
    let next: Element | null = null
    for (const child of Array.from(current.children)) {
      if (child.getAttribute('aria-hidden') === 'true') continue
      if (child.getAttribute('data-mol-id')?.startsWith('margin-notes-mark-')) continue
      if (child.hasAttribute('data-mn-mark')) continue
      if ('style' in child && (child as HTMLElement).style?.position === 'absolute') continue
      next = child
      break
    }
    if (!next) break
    const hasDirectText = Array.from(next.childNodes).some(
      (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
    )
    current = next
    if (hasDirectText || next.children.length === 0) break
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
