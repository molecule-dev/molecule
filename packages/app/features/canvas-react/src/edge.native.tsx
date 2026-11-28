import type { JSX } from 'react'

import { buildEdgePath } from '@molecule/app-canvas-logic'

import type { CanvasEdgeProps } from './CanvasEdge.js'
import { CanvasEdgeView } from './CanvasEdgeView.js'

export { buildEdgePath }
export type { CanvasEdgeProps }

/**
 * Draws the same edge path on a device, sized to include the painted curve.
 *
 * @param props - The edge geometry and visual props.
 * @returns The edge element.
 */
export function CanvasEdge(props: CanvasEdgeProps): JSX.Element {
  return <CanvasEdgeView {...props} containControlPoints />
}
