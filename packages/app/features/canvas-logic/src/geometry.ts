import type { Bounds, CanvasEdgeKind, Point } from './types.js'

/** A command in a canvas path, using the same points for painting and hit-testing. */
export type CanvasPathSegment =
  | { readonly kind: 'line'; readonly to: Point }
  | {
      readonly kind: 'cubic'
      readonly control1: Point
      readonly control2: Point
      readonly to: Point
    }

/** One continuous painted path in local coordinates. */
export interface CanvasPath {
  /** The initial point. */
  readonly start: Point
  /** Drawing commands in paint order. */
  readonly segments: readonly CanvasPathSegment[]
}

/**
 * Create an edge with horizontal Bézier handles.
 *
 * @param start - Source endpoint.
 * @param to - Target endpoint.
 * @param minimumHandle - Minimum length of either control handle.
 * @returns The same cubic geometry for rendering and pointer hits.
 */
export function horizontalBezierPath(start: Point, to: Point, minimumHandle: number): CanvasPath {
  const handle = Math.max(minimumHandle, Math.abs(to.x - start.x) / 2)
  return {
    start,
    segments: [
      {
        kind: 'cubic',
        control1: { x: start.x + handle, y: start.y },
        control2: { x: to.x - handle, y: to.y },
        to,
      },
    ],
  }
}

/**
 * Serialize a canvas path as SVG path data.
 *
 * @param path - The path to paint.
 * @returns SVG path data.
 */
export function canvasPathData(path: CanvasPath): string {
  const point = ({ x, y }: Point): string => `${x} ${y}`
  let commands = `M ${point(path.start)}`
  for (const segment of path.segments) {
    const end = point(segment.to)
    commands +=
      segment.kind === 'line'
        ? ` L ${end}`
        : ` C ${point(segment.control1)}, ${point(segment.control2)}, ${end}`
  }
  return commands
}

/**
 * Build the SVG path for a line, horizontal Bézier, or horizontal-then-vertical edge.
 *
 * @param from - Source endpoint.
 * @param to - Target endpoint.
 * @param kind - Shape of the edge.
 * @returns SVG path data.
 */
export function buildEdgePath(from: Point, to: Point, kind: CanvasEdgeKind): string {
  if (kind === 'bezier') return canvasPathData(horizontalBezierPath(from, to, 20))
  const segments: CanvasPathSegment[] = []
  if (kind === 'orthogonal') segments.push({ kind: 'line', to: { x: to.x, y: from.y } })
  segments.push({ kind: 'line', to })
  return canvasPathData({ start: from, segments })
}

/** A local-to-world affine matrix with the coefficient order used by SVG. */
export interface CanvasAffineTransform {
  /** Horizontal scale. */
  readonly a: number
  /** Vertical shear. */
  readonly b: number
  /** Horizontal shear. */
  readonly c: number
  /** Vertical scale. */
  readonly d: number
  /** Horizontal translation. */
  readonly e: number
  /** Vertical translation. */
  readonly f: number
}

/** The shape used to resolve a hit, in the item's local coordinates. */
export type CanvasHitShape =
  | ({ readonly kind: 'rect' } & Readonly<Bounds>)
  | {
      readonly kind: 'ellipse'
      readonly cx: number
      readonly cy: number
      readonly rx: number
      readonly ry: number
    }
  | {
      readonly kind: 'path'
      readonly path: CanvasPath
      /** Interaction stroke width before applying the item's transform. */
      readonly width: number
    }

/** A painted item and the semantic result of hitting it. */
export interface CanvasHitRegion<T> {
  /** Stable key within the surface. */
  readonly key: string
  /** The hit's priority relative to its own node. */
  readonly kind: 'node' | 'resize' | 'port' | 'edge'
  /** The owning node key for a port or grip. */
  readonly ownerKey?: string
  /** What to return to the caller on a hit. */
  readonly value: T
  /** Shape describing the interaction area. */
  readonly shape: CanvasHitShape
  /** Optional local-to-world transform, including the transforms of enclosing groups. */
  readonly transform?: CanvasAffineTransform
  /** Paint order, from back to front. Defaults to the item's array index. */
  readonly paintOrder?: number
}

/** Moves a world-space point into the painted item’s coordinates. */
function invertPoint(point: Point, transform?: CanvasAffineTransform): Point | undefined {
  if (!transform) return point
  const { a, b, c, d, e, f } = transform
  const determinant = a * d - b * c
  if (determinant === 0 || !Number.isFinite(determinant)) return undefined
  const x = point.x - e
  const y = point.y - f
  return { x: (d * x - c * y) / determinant, y: (a * y - b * x) / determinant }
}

/** Measures the nearest distance to a finite line segment. */
function distanceToLine(point: Point, from: Point, to: Point): number {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return Math.hypot(point.x - from.x, point.y - from.y)
  const u = Math.max(
    0,
    Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / lengthSquared),
  )
  return Math.hypot(point.x - from.x - u * dx, point.y - from.y - u * dy)
}

/** Finds the midpoint between two control points. */
function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

/** Tests the interaction stroke along a cubic Bézier segment. */
function hitsCubic(
  point: Point,
  [a, b, c, d]: readonly [Point, Point, Point, Point],
  radius: number,
  depth = 0,
): boolean {
  // A cubic stays inside its control polygon's bounds. Reject distant subcurves
  // before subdividing so edge hits don't scan the entire path for every contact.
  if (
    point.x < Math.min(a.x, b.x, c.x, d.x) - radius ||
    point.x > Math.max(a.x, b.x, c.x, d.x) + radius ||
    point.y < Math.min(a.y, b.y, c.y, d.y) - radius ||
    point.y > Math.max(a.y, b.y, c.y, d.y) + radius
  ) {
    return false
  }

  const tolerance = Math.min(0.05, radius / 20)
  const flatness = Math.max(distanceToLine(b, a, d), distanceToLine(c, a, d))
  const distance = distanceToLine(point, a, d)
  if (distance > radius + flatness) return false
  if (distance < radius - flatness) return true
  if (flatness <= tolerance || depth === 16) return distance <= radius

  // Bisect using de Casteljau. Using a segment distance for flatness also
  // catches cubics that double back beyond a collinear pair of endpoints.
  const ab = midpoint(a, b)
  const bc = midpoint(b, c)
  const cd = midpoint(c, d)
  const first = midpoint(ab, bc)
  const second = midpoint(bc, cd)
  const split = midpoint(first, second)
  return (
    hitsCubic(point, [a, ab, first, split], radius, depth + 1) ||
    hitsCubic(point, [split, second, cd, d], radius, depth + 1)
  )
}

/** Checks a local point against the shape’s interaction bounds. */
function contains(point: Point, shape: CanvasHitShape): boolean {
  if (shape.kind === 'rect') {
    return (
      shape.width > 0 &&
      shape.height > 0 &&
      point.x >= shape.x &&
      point.x <= shape.x + shape.width &&
      point.y >= shape.y &&
      point.y <= shape.y + shape.height
    )
  }
  if (shape.kind === 'ellipse') {
    if (shape.rx <= 0 || shape.ry <= 0) return false
    return Math.hypot((point.x - shape.cx) / shape.rx, (point.y - shape.cy) / shape.ry) <= 1
  }
  if (shape.width <= 0) return false
  const radius = shape.width / 2
  let from = shape.path.start
  for (const segment of shape.path.segments) {
    const to = segment.to
    if (
      segment.kind === 'line'
        ? distanceToLine(point, from, to) <= radius
        : hitsCubic(point, [from, segment.control1, segment.control2, to], radius)
    ) {
      return true
    }
    from = to
  }
  return false
}

/**
 * Resolve a world-space hit in paint order. When a node wins the hit, a
 * matching grip or port on that same node takes priority.
 *
 * @param point - Pointer position in world space.
 * @param items - Painted hit regions.
 * @returns The frontmost hit's semantic result, if any.
 */
export function hitTestCanvas<T>(
  point: Point,
  items: readonly CanvasHitRegion<T>[],
): T | undefined {
  const hits = items
    .flatMap((item, index) => {
      const local = invertPoint(point, item.transform)
      return local && contains(local, item.shape) ? [{ item, order: item.paintOrder ?? index }] : []
    })
    .sort((a, b) => b.order - a.order)
  const top = hits[0]?.item
  if (top?.kind === 'node') {
    const control = hits.find(
      ({ item }) => item.ownerKey === top.key && (item.kind === 'resize' || item.kind === 'port'),
    )
    if (control) return control.item.value
  }
  return top?.value
}
