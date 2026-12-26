/**
 * DOM geometry and pointer containment for anchored dropdowns.
 *
 * @module
 */

import {
  calculateOverlayPosition,
  type DropdownProps,
  type ElementBox,
  type OverlayAnchorGeometry,
  type OverlayPosition,
  type TooltipPlacement,
} from '@molecule/app-ui'

type Placement = NonNullable<DropdownProps['placement']>
type Align = NonNullable<DropdownProps['align']>

const origin = { scrollX: 0, scrollY: 0 }

/** Reads a browser element's bounds synchronously, including SVG and foreign documents. */
export function readOverlayBox(element: Element): ElementBox {
  const { left: x, top: y, width, height } = element.getBoundingClientRect()
  return { x, y, width, height }
}

/** HTML layout width, which excludes transforms. SVG anchors have no layout width. */
export function readOverlayAnchorWidth(anchor: Element): number | undefined {
  return 'offsetWidth' in anchor && typeof anchor.offsetWidth === 'number'
    ? anchor.offsetWidth
    : undefined
}

const INTERACTIVE_OBSTACLE_SELECTOR =
  'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable="true"], [contenteditable=""]'

const OPPOSITE_SIDE: Record<TooltipPlacement, TooltipPlacement> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
  'top-start': 'bottom-start',
  'top-end': 'bottom-end',
  'bottom-start': 'top-start',
  'bottom-end': 'top-end',
}

/** Reads visible viewport bounding boxes of form inputs near a tooltip trigger. */
function readInteractiveObstacleBoxes(
  anchor: Element,
  surface: Element,
  viewport: ElementBox,
): ElementBox[] {
  const doc = anchor.ownerDocument
  if (!doc || typeof doc.querySelectorAll !== 'function') return []
  const boxes: ElementBox[] = []
  const nodes = doc.querySelectorAll(INTERACTIVE_OBSTACLE_SELECTOR)
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]
    if (
      el === anchor ||
      el === surface ||
      anchor.contains(el) ||
      el.contains(anchor) ||
      surface.contains(el)
    ) {
      continue
    }
    const box = readOverlayBox(el)
    if (box.width <= 0 || box.height <= 0) continue
    if (
      box.x + box.width <= viewport.x ||
      box.x >= viewport.x + viewport.width ||
      box.y + box.height <= viewport.y ||
      box.y >= viewport.y + viewport.height
    ) {
      continue
    }
    boxes.push(box)
  }
  return boxes
}

/** Intersection area between a candidate tooltip rect and an avoided form input box. */
function obstacleOverlapArea(
  left: number,
  top: number,
  surface: Pick<ElementBox, 'width' | 'height'>,
  obstacles: readonly ElementBox[],
): number {
  let area = 0
  for (const box of obstacles) {
    const x = Math.min(left + surface.width, box.x + box.width) - Math.max(left, box.x)
    if (x <= 0) continue
    const y = Math.min(top + surface.height, box.y + box.height) - Math.max(top, box.y)
    if (y > 0) area += x * y
  }
  return area
}

/**
 * Reads a web overlay's placement in page coordinates, with scrollbars excluded from the bounds.
 * @param anchor - Mounted anchor.
 * @param surface - Mounted overlay surface.
 * @param geometry - Placement, offset, padding and collision policy.
 * @returns Position relative to the document portal.
 */
export function measureOverlayPosition(
  anchor: Element,
  surface: Element,
  geometry: OverlayAnchorGeometry,
): OverlayPosition {
  const { documentElement, defaultView } = anchor.ownerDocument
  const { scrollX, scrollY } = defaultView ?? origin
  const position = calculateOverlayPosition(
    readOverlayBox(anchor),
    readOverlayBox(surface),
    { x: 0, y: 0, width: documentElement.clientWidth, height: documentElement.clientHeight },
    geometry,
  )
  return { ...position, top: position.top + scrollY, left: position.left + scrollX }
}

/**
 * Places a tooltip inside its own viewport with the kit's 8px gap and margin,
 * automatically flipping to a clear side when the requested side would cover a
 * visible form input (`input`, `textarea`, `select`, or `contenteditable`).
 */
export function measureTooltipPosition(
  anchor: Element,
  surface: Element,
  placement: TooltipPlacement,
): OverlayPosition {
  const { documentElement, defaultView } = anchor.ownerDocument
  const { scrollX, scrollY } = defaultView ?? origin
  const viewport: ElementBox = {
    x: 0,
    y: 0,
    width: documentElement.clientWidth,
    height: documentElement.clientHeight,
  }
  const anchorBox = readOverlayBox(anchor)
  const surfaceBox = readOverlayBox(surface)
  const baseGeometry = { offset: 8, padding: 8, collision: 'shift' as const }

  let best = calculateOverlayPosition(anchorBox, surfaceBox, viewport, {
    ...baseGeometry,
    placement,
  })
  const obstacles = readInteractiveObstacleBoxes(anchor, surface, viewport)
  if (obstacles.length > 0) {
    let bestOverlap = obstacleOverlapArea(best.left, best.top, surfaceBox, obstacles)
    if (bestOverlap > 0) {
      const axisOverflow = (candidate: TooltipPlacement): number => {
        const raw = calculateOverlayPosition(anchorBox, surfaceBox, viewport, {
          placement: candidate,
          offset: 8,
          padding: 8,
          collision: 'none',
        })
        const minX = viewport.x + 8
        const minY = viewport.y + 8
        const maxX = viewport.x + viewport.width - 8 - surfaceBox.width
        const maxY = viewport.y + viewport.height - 8 - surfaceBox.height
        return candidate === 'left' || candidate === 'right'
          ? Math.max(0, minX - raw.left) + Math.max(0, raw.left - maxX)
          : Math.max(0, minY - raw.top) + Math.max(0, raw.top - maxY)
      }
      let bestOverflow = axisOverflow(best.placement)
      const perpendicular: readonly TooltipPlacement[] =
        placement === 'left' || placement === 'right' ? ['top', 'bottom'] : ['right', 'left']
      const candidates: TooltipPlacement[] = [OPPOSITE_SIDE[placement], ...perpendicular]
      for (const side of candidates) {
        const overflow = axisOverflow(side)
        if (overflow > bestOverflow) continue
        const pos = calculateOverlayPosition(anchorBox, surfaceBox, viewport, {
          ...baseGeometry,
          placement: side,
        })
        const overlap = obstacleOverlapArea(pos.left, pos.top, surfaceBox, obstacles)
        if (overlap < bestOverlap || (overlap === bestOverlap && overflow < bestOverflow)) {
          best = pos
          bestOverlap = overlap
          bestOverflow = overflow
          if (bestOverlap === 0 && bestOverflow === 0) break
        }
      }
    }
  }

  return { ...best, top: best.top + scrollY, left: best.left + scrollX }
}

/**
 * Calculates absolute menu offsets from viewport rectangles and page scroll.
 *
 * @param trigger - The trigger rectangle.
 * @param menu - The menu rectangle.
 * @param placement - The desired side and optional edge of the trigger.
 * @param align - The alignment for top and bottom placements.
 * @param offset - The gap between the trigger and menu in CSS pixels.
 * @param scroll - The page scroll in the trigger's window.
 * @returns The top and left offsets in CSS pixels.
 */
export function calculateDropdownPosition(
  trigger: DOMRectReadOnly,
  menu: DOMRectReadOnly,
  placement: Placement,
  align: Align,
  offset = 4,
  { scrollX, scrollY }: Pick<Window, 'scrollX' | 'scrollY'> = origin,
): { top: number; left: number } {
  const { top, left } = calculateOverlayPosition(
    { x: trigger.left, y: trigger.top, width: trigger.width, height: trigger.height },
    menu,
    { x: 0, y: 0, width: 0, height: 0 },
    { placement, align, offset, padding: 0, collision: 'none' },
  )
  return { top: top + scrollY, left: left + scrollX }
}

/**
 * Measures a dropdown in the coordinate space of its trigger's document.
 *
 * @param trigger - The mounted trigger.
 * @param menu - The mounted menu.
 * @param placement - The desired dropdown placement.
 * @param align - The alignment within the placement axis.
 * @returns The top and left offsets in CSS pixels.
 */
export function measureDropdownPosition(
  trigger: Element,
  menu: Element,
  placement: Placement,
  align: Align,
): { top: number; left: number } {
  const { top, left } = measureOverlayPosition(trigger, menu, {
    placement,
    align,
    offset: 4,
    padding: 0,
    collision: 'none',
  })
  return { top, left }
}

/**
 * Checks whether a dispatched pointer event reached either part of an anchored overlay.
 *
 * @param event - The event on the owner document.
 * @param trigger - The mounted trigger.
 * @param surface - The mounted menu.
 * @returns Whether the event originated outside both elements.
 */
export function isOutsideOverlay(event: Event, trigger: Element, surface: Element): boolean {
  const path = event.composedPath()
  return !path.includes(trigger) && !path.includes(surface)
}
