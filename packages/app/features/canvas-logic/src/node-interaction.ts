import { createCanvasInteraction } from './interaction.js'
import type { CanvasContact, CanvasContactHandler } from './surface-input.js'
import type { Point, Size } from './types.js'
import { takeDragDelta } from './viewport.js'

/** One incremental node movement in canvas units. */
export interface CanvasNodeDrag {
  /** Resulting top-left position. */
  position: Point
  /** World displacement since the preceding move. */
  delta: Point
  /** True on the first nonzero move. */
  start: boolean
  /** True on termination. */
  end: boolean
}

/** One southeast resize in canvas units. */
export interface CanvasNodeResize {
  /** The node's top-left position. */
  position: Point
  /** Resulting node size. */
  size: Size
  /** True on termination. */
  end: boolean
}

/** Geometry and callbacks for the node's current render. */
export interface CanvasNodeInteractionOptions {
  /** The authored top-left position. */
  position: Point
  /** Explicit node size. A resize handle is present only when it is specified. */
  size?: Size
  /** Zoom currently applied by the enclosing surface. */
  zoom: number
  /** Receives an unmodified contact release. */
  select?: (point: CanvasContact) => void
  /** Receives a stationary release when the surface resolved the child geometrically. */
  selectFromSurface?: (point: CanvasContact) => void
  /** Receives incremental and terminal drag events. */
  move?: (info: CanvasNodeDrag) => void
  /** Receives incremental and terminal resize events. */
  resize?: (info: CanvasNodeResize) => void
}

/** Separate node body and southeast grip bindings backed by one editing owner. */
export interface CanvasNodeInteraction {
  /** The node body acquires a selection or node drag. */
  body: CanvasContactHandler
  /** Uses the same node state when a surface resolves the body as its painted hit. */
  surfaceBody: CanvasContactHandler
  /** The grip acquires resize ahead of the node body. */
  grip: CanvasContactHandler
  /** Resizes by a canvas-unit increment for keyboard and assistive activation. */
  resizeBy(delta: Point): void
  /** Retires the active edit when its node is removed from the scene. */
  cancel(): void
}

type NodeSession =
  | { kind: 'drag'; position: Point; previous: Point; moved: boolean }
  | { kind: 'resize'; size: Size }

const ZERO: Point = { x: 0, y: 0 }

/**
 * Owns tap, incremental world drag and resize policy independently of the renderer.
 * The kit offers the deepest control first, while this state prevents the same node
 * from acquiring body drag after its grip has acquired resize.
 *
 * @param read - Reads current options when a sample arrives.
 * @returns The handlers for a node and its resize grip.
 */
export function createCanvasNodeInteraction(
  read: () => CanvasNodeInteractionOptions,
): CanvasNodeInteraction {
  const gesture = createCanvasInteraction<NodeSession>()

  /** Reports the last drag position once and selects only on release of a stationary tap. */
  function finishDrag(released?: CanvasContact, fromSurface = false): void {
    if (gesture.active?.kind !== 'drag') return
    const active = gesture.take()
    if (active?.kind !== 'drag') return
    if (active.moved) {
      read().move?.({ position: active.position, delta: ZERO, start: false, end: true })
    } else if (released) {
      const options = read()
      const select = fromSurface ? (options.selectFromSurface ?? options.select) : options.select
      select?.(released)
    }
  }

  /** Computes the new size from the grip's original dimensions and a cumulative world delta. */
  function resized(size: Size, delta: Point): Size {
    return {
      width: Math.max(0, size.width + delta.x),
      height: Math.max(0, size.height + delta.y),
    }
  }

  /** Delivers the public resize callback using the current top-left position. */
  function report(size: Size, end: boolean): void {
    const options = read()
    options.resize?.({ position: options.position, size, end })
  }

  /** Retires the grip before reporting termination so cancellation cannot report twice. */
  function finishResize(): void {
    const active = gesture.active
    if (active?.kind !== 'resize') return
    gesture.take()
    report(read().size ?? active.size, true)
  }

  const body: CanvasContactHandler = {
    onStart({ dx, dy }) {
      gesture.begin({
        kind: 'drag',
        position: read().position,
        previous: { x: dx, y: dy },
        moved: false,
      })
    },
    onMove({ dx, dy }) {
      const active = gesture.active
      if (active?.kind !== 'drag') return
      const options = read()
      const next = { x: dx, y: dy }
      const delta = takeDragDelta(active.previous, next, options.zoom)
      if (delta.x === 0 && delta.y === 0) return
      active.previous = next
      active.position = { x: active.position.x + delta.x, y: active.position.y + delta.y }
      const start = !active.moved
      active.moved = true
      options.move?.({ position: active.position, delta, start, end: false })
    },
    onEnd: finishDrag,
    onCancel: () => finishDrag(),
  }
  return {
    body,
    surfaceBody: { ...body, onEnd: (point) => finishDrag(point, true) },
    grip: {
      onStart() {
        const { size, resize } = read()
        if (size && resize) gesture.begin({ kind: 'resize', size })
      },
      onMove({ dx, dy }) {
        const active = gesture.active
        if (active?.kind !== 'resize') return
        report(resized(active.size, takeDragDelta(ZERO, { x: dx, y: dy }, read().zoom)), false)
      },
      onEnd: finishResize,
      onCancel: finishResize,
    },
    resizeBy(delta) {
      const { size } = read()
      if (size && !gesture.active) report(resized(size, delta), true)
    },
    cancel() {
      finishDrag()
      finishResize()
    },
  }
}
