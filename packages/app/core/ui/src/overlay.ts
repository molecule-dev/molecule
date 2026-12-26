/**
 * Renderer-neutral options for overlay layers.
 * @module
 */

import type { ElementBox, ElementHandle } from './elements.js'
import type { TooltipPlacement } from './types.js'

/** A mounted element that a layer can use for focus or ownership. */
export interface OverlayTarget {
  readonly current: ElementHandle | null
}

/** Why the platform requested that an overlay close. */
export type OverlayDismissReason = 'escape' | 'back' | 'outside' | 'backdrop'

/** Modal layers block dismissal below them. Toast layers are passive. */
export type OverlayLayerKind = 'modal' | 'popover' | 'tooltip' | 'toast'

/** Initial focus and focus restoration for a blocking layer. */
export interface OverlayFocusOptions {
  trap: true
  initial?: OverlayTarget
  restore: 'opener' | OverlayTarget | false
}

/** Registration for an overlay, independent of where its surface is presented. */
export interface OverlayLayerOptions {
  open: boolean
  kind: OverlayLayerKind
  surface: OverlayTarget
  anchor?: OverlayTarget
  dismissKey?: boolean
  dismissBackdrop?: boolean
  /** Dismiss outside the given elements on press start or activation. */
  outside?: { inside: readonly OverlayTarget[]; phase: 'start' | 'activate' }
  focus?: OverlayFocusOptions
  lockScroll?: boolean
  onDismiss?: (reason: OverlayDismissReason) => void
}

/** Placement and collision policy for an anchored layer, in renderer-local units. */
export interface OverlayAnchorGeometry {
  placement: TooltipPlacement
  align?: 'start' | 'center' | 'end'
  offset: number
  padding: number
  collision: 'none' | 'shift' | 'flip-shift'
  /** Optional rects (in the same coordinate space) the surface should avoid overlapping. */
  avoid?: readonly ElementBox[]
}
