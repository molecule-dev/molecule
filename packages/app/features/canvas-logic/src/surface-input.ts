import { createCanvasInteraction } from './interaction.js'
import type { Bounds, Point } from './types.js'
import { type CanvasZoomSample, takeDragDelta } from './viewport.js'

/** A sample from the kit contact owner, in the current host's untransformed screen frame. */
export interface CanvasContact extends Readonly<Point> {
  /** Screen displacement from contact-down. */
  readonly dx: number
  /** Screen displacement from contact-down. */
  readonly dy: number
  /** The host's bounds in the renderer's window coordinates. */
  readonly bounds: Readonly<Bounds>
  /** Whether Alt or Option was held. */
  readonly altKey: boolean
  /** Whether Control was held. */
  readonly ctrlKey: boolean
  /** Whether Meta or Command was held. */
  readonly metaKey: boolean
  /** Whether Shift was held. */
  readonly shiftKey: boolean
}

/** Phases delivered by the kit drag owner. */
export interface CanvasContactHandler {
  /** Direction used when negotiating scroll ownership. */
  axis?: 'horizontal' | 'vertical' | 'both'
  /** Enables long-press ownership inside a touch scroller. */
  touchStart?: 'immediate' | 'longPress'
  /** Receives the first acquired sample. */
  onStart(point: CanvasContact): void
  /** Receives motion from the active contact. */
  onMove?(point: CanvasContact): void
  /** Receives release from the active contact. */
  onEnd?(point: CanvasContact): void
  /** Receives interruption with the last reliable sample. */
  onCancel?(point: CanvasContact): void
}

/** Current surface policy read at contact start. */
export interface CanvasSurfaceDragOptions {
  /** Routes a surface-owned contact to a painted child before a tool or pan. */
  pickDrag?: (contact: CanvasContact) => CanvasContactHandler | undefined
  /** A content tool that acquires ahead of the background pan. */
  contentDrag?: CanvasContactHandler
  /** Whether a background contact can pan. */
  panOnDrag?: boolean
  /** Reports a background contact in the portable form. */
  onBackgroundContact?: (contact: CanvasContact) => void
  /** Pans by an incremental screen delta. */
  panBy(dx: number, dy: number): void
}

/**
 * Keeps the contact's edit or pan owner through release or cancellation even if tool props change.
 * The kit owns capture, scroll and pinch takeover and supplies all contact samples.
 *
 * @param read - Current tool, background behavior and pan callback.
 * @returns The handlers to install on the surface's kit gesture.
 */
export function createCanvasSurfaceDrag(
  read: () => CanvasSurfaceDragOptions,
): CanvasContactHandler {
  const gesture = createCanvasInteraction<CanvasContactHandler>()
  let previous: Point = { x: 0, y: 0 }
  const pan: CanvasContactHandler = {
    onStart(contact) {
      previous = { x: contact.dx, y: contact.dy }
    },
    onMove(contact) {
      const next = { x: contact.dx, y: contact.dy }
      const delta = takeDragDelta(previous, next, 1)
      previous = next
      read().panBy(delta.x, delta.y)
    },
  }
  return {
    get axis() {
      return read().contentDrag?.axis
    },
    get touchStart() {
      return read().contentDrag?.touchStart
    },
    onStart(contact) {
      const settings = read()
      const hit = settings.pickDrag?.(contact)
      const owner = hit ?? settings.contentDrag ?? (settings.panOnDrag !== false ? pan : undefined)
      if (owner && gesture.begin(owner)) owner.onStart(contact)
      if (!hit && !settings.contentDrag) settings.onBackgroundContact?.(contact)
    },
    onMove(contact) {
      gesture.active?.onMove?.(contact)
    },
    onEnd(contact) {
      gesture.take()?.onEnd?.(contact)
    },
    onCancel(contact) {
      // A tool can opt into an ordinary end when no dedicated cancel handler is needed.
      const owner = gesture.take()
      if (owner?.onCancel) owner.onCancel(contact)
      else owner?.onEnd?.(contact)
    },
  }
}

/**
 * Applies the surface's configured wheel step, or passes a moving two-contact focal point through.
 *
 * @param sample - The kit's focal zoom or pinch sample.
 * @param step - The canvas surface wheel step.
 * @returns The zoom multiplier and the focal position before and after the sample.
 */
export function canvasZoomSample(
  sample: CanvasZoomSample,
  step: number,
): { factor: number; from: Point; at: Point } {
  return sample.kind === 'pinch'
    ? sample
    : { factor: sample.deltaY < 0 ? step : 1 / step, from: sample.at, at: sample.at }
}
