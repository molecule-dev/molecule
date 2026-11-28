import { createContext } from 'react'

import {
  type CanvasContact,
  type CanvasContactHandler,
  type CanvasHitRegion,
  canvasToScreen,
  hitTestCanvas,
  screenToCanvas,
} from '@molecule/app-canvas-logic'

import type { Bounds, CanvasViewport } from './types.js'

interface Target {
  bounds: Bounds
  drag: CanvasContactHandler
}

/** One node's body and optional resize grip, in canvas paint order. */
export type CanvasNodeHits = () => CanvasHitRegion<Target>[]

interface CanvasViewScope {
  viewport: CanvasViewport
  register?: (key: string, hits: CanvasNodeHits) => () => void
}

/** Current viewport and the device scene's per-mount hit registrations. */
export const CanvasViewportScope = createContext<CanvasViewScope | undefined>(undefined)

/**
 * Uses painted bounds to resolve a child when the kit grants the contact to the device surface.
 * Keeps the surface's kit drag owner and expresses the release in the hit child's screen frame.
 *
 * @param nodes - Mounted nodes in back-to-front paint order.
 * @param contact - The initial untransformed surface sample.
 * @param readViewport - The current canvas viewport.
 * @returns The resolved node or grip handlers, if a painted item won the hit.
 */
export function pickCanvasNode(
  nodes: ReadonlyMap<string, CanvasNodeHits>,
  contact: CanvasContact,
  readViewport: () => CanvasViewport,
): CanvasContactHandler | undefined {
  const viewport = readViewport()
  const target = hitTestCanvas(
    screenToCanvas(contact, viewport),
    Array.from(nodes.values()).flatMap((read) => read()),
  )
  if (!target) return
  const { drag, bounds } = target
  /**
   * Projects the surface sample into the selected child's frame without altering its displacement.
   *
   * @param point - Sample in the original surface frame.
   * @returns The same contact relative to the registered hit.
   */
  function local(point: CanvasContact): CanvasContact {
    const current = readViewport()
    const origin = canvasToScreen(bounds, current)
    return {
      ...point,
      x: point.x - origin.x,
      y: point.y - origin.y,
      bounds: {
        x: point.bounds.x + origin.x,
        y: point.bounds.y + origin.y,
        width: bounds.width * current.zoom,
        height: bounds.height * current.zoom,
      },
    }
  }
  return {
    onStart: (point) => drag.onStart(local(point)),
    onMove: (point) => drag.onMove?.(local(point)),
    onEnd: (point) => drag.onEnd?.(local(point)),
    onCancel: (point) => drag.onCancel?.(local(point)),
  }
}
