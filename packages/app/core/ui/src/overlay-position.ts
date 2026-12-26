/**
 * Placement of anchored surfaces in a common coordinate space.
 * @module
 */

import type { ElementBox } from './elements.js'
import type { OverlayAnchorGeometry } from './overlay.js'
import type { TooltipPlacement } from './types.js'

/** The positioned surface's origin, and the side it ended up on. */
export interface OverlayPosition {
  top: number
  left: number
  placement: TooltipPlacement
}

const opposite: Record<TooltipPlacement, TooltipPlacement> = {
  top: 'bottom',
  bottom: 'top',
  left: 'right',
  right: 'left',
  'top-start': 'bottom-start',
  'top-end': 'bottom-end',
  'bottom-start': 'top-start',
  'bottom-end': 'top-end',
}

/** Places a surface on one side of the anchor, accounting for its cross-axis alignment. */
function place(
  anchor: ElementBox,
  surface: Pick<ElementBox, 'width' | 'height'>,
  placement: TooltipPlacement,
  align: OverlayAnchorGeometry['align'],
  offset: number,
): OverlayPosition {
  const { x, y, width, height } = anchor
  if (placement === 'left' || placement === 'right') {
    return {
      placement,
      top: y + height / 2 - surface.height / 2,
      left: placement === 'left' ? x - surface.width - offset : x + width + offset,
    }
  }
  const alignment = placement.endsWith('-start')
    ? 'start'
    : placement.endsWith('-end')
      ? 'end'
      : align
  return {
    placement,
    top: placement.startsWith('top') ? y - surface.height - offset : y + height + offset,
    left:
      alignment === 'start'
        ? x
        : alignment === 'end'
          ? x + width - surface.width
          : x + width / 2 - surface.width / 2,
  }
}

/** Keeps the leading edge visible even when there is no room for the entire surface. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, value), Math.max(min, max))
}

/** Perpendicular fallback sides tried only when both primary-axis sides cover an obstacle. */
function perpendicularSides(placement: TooltipPlacement): readonly TooltipPlacement[] {
  return placement === 'left' || placement === 'right' ? ['top', 'bottom'] : ['right', 'left']
}

/** Intersection area between two axis-aligned boxes, in squared CSS pixels. */
function overlapArea(
  left: number,
  top: number,
  width: number,
  height: number,
  obstacle: ElementBox,
): number {
  const x = Math.min(left + width, obstacle.x + obstacle.width) - Math.max(left, obstacle.x)
  if (x <= 0) return 0
  const y = Math.min(top + height, obstacle.y + obstacle.height) - Math.max(top, obstacle.y)
  return y > 0 ? x * y : 0
}

/** Total overlap area between a positioned surface and all avoided obstacles. */
function totalObstacleOverlap(
  left: number,
  top: number,
  surface: Pick<ElementBox, 'width' | 'height'>,
  avoid: readonly ElementBox[],
): number {
  let area = 0
  for (const box of avoid) {
    area += overlapArea(left, top, surface.width, surface.height, box)
  }
  return area
}

/**
 * Positions an anchored surface. All inputs use the same coordinate space.
 * When flipping is enabled, the less obstructed side wins and ties keep the requested side.
 * When `avoid` rects are supplied (e.g. nearby form inputs for tooltips), alternative sides
 * are considered so the surface avoids covering inputs whenever a clear side fits in view.
 *
 * @param anchor - Bounds of the reference element.
 * @param surface - Dimensions of the surface to position.
 * @param viewport - Available bounds before applying padding.
 * @param geometry - Placement, gap, padding, collision policy and optional obstacle rects.
 * @returns Coordinates in the input space and the resolved placement.
 */
export function calculateOverlayPosition(
  anchor: ElementBox,
  surface: Pick<ElementBox, 'width' | 'height'>,
  viewport: ElementBox,
  { placement, align, offset, padding, collision, avoid }: OverlayAnchorGeometry,
): OverlayPosition {
  let positioned = place(anchor, surface, placement, align, offset)
  if (collision === 'none') return positioned

  const minX = viewport.x + padding
  const minY = viewport.y + padding
  const maxX = viewport.x + viewport.width - padding - surface.width
  const maxY = viewport.y + viewport.height - padding - surface.height

  const axisOverflow = (pos: OverlayPosition): number =>
    pos.placement === 'left' || pos.placement === 'right'
      ? Math.max(0, minX - pos.left) + Math.max(0, pos.left - maxX)
      : Math.max(0, minY - pos.top) + Math.max(0, pos.top - maxY)

  if (collision === 'flip-shift') {
    const flipped = place(anchor, surface, opposite[placement], align, offset)
    // Only overflow along the placement axis can be improved by flipping.
    if (axisOverflow(flipped) < axisOverflow(positioned)) positioned = flipped
  }

  let bestLeft = clamp(positioned.left, minX, maxX)
  let bestTop = clamp(positioned.top, minY, maxY)

  if (avoid && avoid.length > 0) {
    let bestOverlap = totalObstacleOverlap(bestLeft, bestTop, surface, avoid)
    if (bestOverlap > 0) {
      let bestOverflow = axisOverflow(positioned)
      const candidates: TooltipPlacement[] = [
        positioned.placement,
        opposite[positioned.placement],
        ...perpendicularSides(positioned.placement),
      ]
      for (let i = 1; i < candidates.length; i++) {
        const candidatePos = place(anchor, surface, candidates[i], align, offset)
        const candidateOverflow = axisOverflow(candidatePos)
        // Never move a tooltip off-screen to dodge an obstacle.
        if (candidateOverflow > bestOverflow) continue
        const candidateLeft = clamp(candidatePos.left, minX, maxX)
        const candidateTop = clamp(candidatePos.top, minY, maxY)
        const candidateOverlap = totalObstacleOverlap(candidateLeft, candidateTop, surface, avoid)
        if (
          candidateOverlap < bestOverlap ||
          (candidateOverlap === bestOverlap && candidateOverflow < bestOverflow)
        ) {
          positioned = candidatePos
          bestLeft = candidateLeft
          bestTop = candidateTop
          bestOverlap = candidateOverlap
          bestOverflow = candidateOverflow
          if (bestOverlap === 0 && bestOverflow === 0) break
        }
      }
    }
  }

  return {
    placement: positioned.placement,
    left: bestLeft,
    top: bestTop,
  }
}
