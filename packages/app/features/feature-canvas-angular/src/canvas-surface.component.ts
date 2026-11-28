/**
 * CanvasSurface component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, type OnDestroy, type OnInit, signal } from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import {
  type CanvasContact,
  canvasZoomSample,
  clampViewport,
  createCanvasSurfaceDrag,
  panViewport,
  zoomViewport,
} from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { type ElementDrag, getClassMap, type UIClassMap } from '@molecule/app-ui'

import type { CanvasViewport, ViewportLimits } from './types.js'

/** The viewport an uncontrolled surface starts from (React's `useState` default). */
const DEFAULT_VIEWPORT: CanvasViewport = { x: 0, y: 0, zoom: 1 }

/**
 * CanvasSurface component.
 *
 * Pan/zoom container — the shared base every canvas variant builds on. The host
 * IS the outer `<div>` (`div[mol-canvas-surface]`), matching React's root
 * exactly. Wheel scroll zooms around the cursor; primary-button drag on the
 * empty surface pans; children render inside a CSS-transformed inner layer so
 * they live in canvas-coordinate-space. Children that handle their own pointer
 * gestures should stop propagation on pointerdown to suppress surface pan.
 *
 * Children are projected content: everything inside the host lands in the
 * inner canvas-space layer.
 */
@Component({
  selector: 'div[mol-canvas-surface]',
  standalone: true,
  inputs: [
    'viewport',
    'initialViewport',
    'onViewportChange',
    'limits',
    'zoomFactor',
    'panOnDrag',
    'onBackgroundPointerDown',
    'onBackgroundContact',
    'contentDrag',
    'width',
    'height',
    'ariaLabel',
    'className',
  ],
  host: {
    role: 'application',
    'data-mol-id': 'canvas-surface',
    '[attr.aria-label]': 'resolvedAriaLabel()',
    '[class]': 'classes()',
    '[style.position]': "'relative'",
    '[style.overflow]': "'hidden'",
    '[style.touch-action]': "'none'",
    '[style.width.px]': 'width',
    '[style.height.px]': 'height',
    '(pointerdown)': 'onPointerDown($event)',
  },
  template: `<div
    data-mol-id="canvas-surface-inner"
    [attr.data-canvas-zoom]="currentViewport().zoom"
    [attr.data-canvas-x]="currentViewport().x"
    [attr.data-canvas-y]="currentViewport().y"
    [style.position]="'absolute'"
    [style.top]="'0px'"
    [style.left]="'0px'"
    [style.transform-origin]="'0 0'"
    [style.transform]="innerTransform()"
    [style.width]="'0px'"
    [style.height]="'0px'"
  >
    <ng-content></ng-content>
  </div>`,
})
export class CanvasSurface implements OnInit, OnDestroy {
  /** Controlled viewport; omit it for an uncontrolled surface. */
  viewport?: CanvasViewport
  /** Initial viewport (uncontrolled mode only, read once). */
  initialViewport?: CanvasViewport
  /** Called whenever the viewport changes. */
  onViewportChange?: (next: CanvasViewport) => void
  /** Optional clamping limits applied on every viewport update. */
  limits?: ViewportLimits
  /** Wheel-zoom factor per scroll tick (defaults to `1.1` at read time). */
  zoomFactor?: number
  /** Whether dragging the empty surface pans (React's default `true`). */
  panOnDrag?: boolean
  /** Called when an empty-area pointerdown fires. */
  onBackgroundPointerDown?: (e: PointerEvent) => void
  /** Reports an acquired background contact in portable coordinates. */
  onBackgroundContact?: (contact: CanvasContact) => void
  /** Receives content-tool samples in the unscaled surface coordinates. */
  contentDrag?: ElementDrag
  /** Width of the surface in CSS pixels. */
  width?: number
  /** Height of the surface in CSS pixels. */
  height?: number
  /** Optional aria-label override (defaults to a translated label). */
  ariaLabel?: string
  /** Extra classes merged onto the outer wrapper. */
  className?: string

  /** The host element (this component's root), for pointer coordinates. */
  private readonly host = inject<ElementRef<HTMLDivElement>>(ElementRef)
  /** Reactive translation. */
  private readonly i18n = useTranslation()

  /** The uncontrolled viewport (React's `useState` seed, read once). */
  private readonly internal = signal(DEFAULT_VIEWPORT)

  private readonly gesture = createWebDrag({
    drag: createCanvasSurfaceDrag(() => ({
      contentDrag: this.contentDrag,
      panOnDrag: this.panOnDrag,
      onBackgroundContact: this.onBackgroundContact,
      panBy: (x, y) => this.panBy(x, y),
    })),
    zoom: {
      wheel: 'all',
      onZoom: (sample) => {
        const { factor, from, at } = canvasZoomSample(sample, this.zoomFactor ?? 1.1)
        const current = this.currentViewport()
        const next = zoomViewport(current, factor, from, at, this.limits)
        if (next !== current) this.setViewport(next)
      },
    },
  })

  /**
   * Seeds the uncontrolled viewport from the initial one, once (React's
   * `useRef` seed): inputs are set before this hook runs.
   */
  ngOnInit(): void {
    this.internal.set(this.initialViewport ?? DEFAULT_VIEWPORT)
    this.gesture.attach(this.host.nativeElement)
  }

  /** Retires the pointer and wheel binding when the host is removed. */
  ngOnDestroy(): void {
    this.gesture.attach(null)
  }

  /**
   * The current class map.
   *
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the wrapper class list.
   *
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().position('relative'), this.cm().surfaceSecondary, this.className)
  }

  /**
   * The accessible name of the surface.
   *
   * @returns The label.
   */
  resolvedAriaLabel(): string {
    return (
      this.ariaLabel ?? this.i18n.t('canvas.aria.surface', {}, { defaultValue: 'Canvas surface' })
    )
  }

  /**
   * The viewport in effect: the controlled one, or the internal state.
   *
   * @returns The current viewport.
   */
  currentViewport(): CanvasViewport {
    return this.viewport ?? this.internal()
  }

  /**
   * The inner layer's transform (canvas-space children).
   *
   * @returns The CSS transform string.
   */
  innerTransform(): string {
    const vp = this.currentViewport()
    return `scale(${vp.zoom}) translate(${-vp.x}px, ${-vp.y}px)`
  }

  /**
   * Replaces the viewport (clamped), reports it, and keeps it when uncontrolled.
   *
   * @param next - The desired viewport.
   */
  setViewport(next: CanvasViewport): void {
    const clamped = clampViewport(next, this.limits)
    this.onViewportChange?.(clamped)
    if (this.viewport === undefined) this.internal.set(clamped)
  }

  /**
   * Pans by a screen-space delta, interpreted through the current zoom.
   *
   * @param deltaX - Screen-space x delta.
   * @param deltaY - Screen-space y delta.
   */
  panBy(deltaX: number, deltaY: number): void {
    this.setViewport(panViewport(this.currentViewport(), { x: deltaX, y: deltaY }))
  }

  /**
   * Zooms around a screen-space focal point, holding its canvas-space position.
   *
   * @param factor - Zoom multiplier (> 1 zooms in).
   * @param focalScreenX - Focal x in screen space.
   * @param focalScreenY - Focal y in screen space.
   */
  zoomBy(factor: number, focalScreenX: number, focalScreenY: number): void {
    const current = this.currentViewport()
    const at = { x: focalScreenX, y: focalScreenY }
    const next = zoomViewport(current, factor, at, at, this.limits)
    if (next !== current) this.setViewport(next)
  }

  /**
   * Handles a surface pointer-down: background callback, then pan.
   *
   * @param event - The pointer event.
   */
  onPointerDown(event: PointerEvent): void {
    const host = this.host.nativeElement
    const background = event.target === host
    if (background) this.onBackgroundPointerDown?.(event)
    if (background || this.contentDrag) this.gesture.start(host, event)
  }
}
