import type { JSX } from 'react'

import { buildEdgePath } from '@molecule/app-canvas-logic'
import { useTranslation } from '@molecule/app-react'
import { getClassMap, type WebStyle } from '@molecule/app-ui'
import { Path, Svg } from '@molecule/app-ui-react/elements'

import type { CanvasEdgeProps } from './CanvasEdge.js'
import type { Point } from './types.js'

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
export function CanvasEdgeView(
  props: CanvasEdgeProps & { containControlPoints?: boolean },
): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()

  const {
    from,
    to,
    kind = 'line',
    strokeWidth = 2,
    stroke = 'currentColor',
    ariaLabel,
    children,
    className,
    containControlPoints,
  } = props

  const margin = Math.max(20, strokeWidth * 4)
  const horizontalSpan = Math.abs(to.x - from.x)
  // A reverse Bézier can extend past both endpoints. The device SVG bitmap clips
  // to the view frame, so keep the control hull and rounded stroke caps inside it.
  const sides =
    containControlPoints && kind === 'bezier' && from.x > to.x
      ? Math.max(margin, horizontalSpan / 2 + strokeWidth / 2)
      : margin
  const minX = Math.min(from.x, to.x) - sides
  const minY = Math.min(from.y, to.y) - margin
  const width = horizontalSpan + sides * 2
  const height = Math.abs(to.y - from.y) + margin * 2

  // Express the path in viewBox-local coordinates so we can position the
  // <svg> at (minX, minY) and have the geometry inside start at 0,0.
  const localFrom: Point = { x: from.x - minX, y: from.y - minY }
  const localTo: Point = { x: to.x - minX, y: to.y - minY }
  const d = buildEdgePath(localFrom, localTo, kind)

  const wrapperStyle: WebStyle = {
    position: 'absolute',
    left: minX,
    top: minY,
    width,
    height,
    pointerEvents: 'none',
    overflow: 'visible',
  }

  const resolvedAriaLabel = ariaLabel ?? t('canvas.aria.edge', {}, { defaultValue: 'Canvas edge' })

  return (
    <Svg
      role="img"
      aria-label={resolvedAriaLabel}
      data-mol-id="canvas-edge"
      data-edge-kind={kind}
      className={cm.cn(cm.position('absolute'), className)}
      webStyle={wrapperStyle}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      <Path
        d={d}
        fill="none"
        stroke={stroke}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        data-mol-id="canvas-edge-path"
      />
      {children}
    </Svg>
  )
}
