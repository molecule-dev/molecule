import type { JSX } from 'react'

import { buildEdgePath } from '@molecule/app-canvas-logic'
import type { ShapeNode } from '@molecule/app-ui-react/elements'

import { CanvasEdgeView } from './CanvasEdgeView.js'
import type { CanvasEdgeKind, Point } from './types.js'

/** `<CanvasEdge>` props. */
export interface CanvasEdgeProps {
  /** Edge starting point in canvas-space. */
  from: Point
  /** Edge ending point in canvas-space. */
  to: Point
  /**
   * Edge geometry. `'line'` is a straight segment, `'bezier'` is a
   * cubic with horizontal-first handles, `'orthogonal'` is a
   * right-angle path that goes horizontal-then-vertical from `from`.
   * Defaults to `'line'`.
   */
  kind?: CanvasEdgeKind
  /** Stroke width in canvas units. Defaults to `2`. */
  strokeWidth?: number
  /** SVG `stroke` attribute (color). Defaults to `'currentColor'`. */
  stroke?: string
  /** Optional aria-label override (defaults to a translated label). */
  ariaLabel?: string
  /** Optional SVG elements rendered inside the edge SVG (e.g. arrowheads or labels). */
  children?: ShapeNode
  /** Extra classes merged onto the wrapper. */
  className?: string
}

export { buildEdgePath }

/**
 * Generic edge between two canvas-space points. Renders an absolutely-
 * positioned SVG that spans the bounding box of the two endpoints (with
 * a small overflow margin so curves and bezier handles aren't clipped).
 *
 * Domain semantics (which nodes are connected, edge labels, arrowheads,
 * directionality) live in wrapper packages — this base just draws the
 * geometry.
 *
 * @param props - Component props.
 * @returns The edge element.
 */
export function CanvasEdge(props: CanvasEdgeProps): JSX.Element {
  return <CanvasEdgeView {...props} />
}
