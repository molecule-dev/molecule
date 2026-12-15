/**
 * WhiteboardCanvas component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, type OnDestroy, type OnInit, signal } from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import {
  canvasZoomSample,
  createCanvasSurfaceDrag,
  panViewport,
  zoomViewport,
} from '@molecule/app-canvas-logic'
import {
  createWhiteboardInteraction,
  type WhiteboardDraft,
} from '@molecule/app-canvas-logic/whiteboard'
import type { CanvasViewport, ViewportLimits } from '@molecule/app-feature-canvas-angular'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'

import { buildShapePath, buildStrokePath, shapeBounds } from './strokes.js'
import type {
  WhiteboardChange,
  WhiteboardShape,
  WhiteboardStickyNote,
  WhiteboardStroke,
  WhiteboardTool,
} from './types.js'

/** The viewport an uncontrolled surface starts from (React's `useState` default). */
const DEFAULT_VIEWPORT: CanvasViewport = { x: 0, y: 0, zoom: 1 }

/**
 * WhiteboardCanvas component.
 *
 * The host IS the pan/zoom surface element (`div[mol-whiteboard-canvas]`),
 * matching React's root (`<CanvasSurface>`'s `<div role="application"
 * data-mol-id="canvas-surface">`) exactly. Pan + zoom are handled here the way
 * the base surface does it. The shared whiteboard controller handles tools,
 * and this component renders their strokes, shapes and sticky notes. All styling goes
 * through `getClassMap()`; all user-facing text goes through `t()`.
 *
 * Controlled state model: pass `strokes` / `shapes` / `stickyNotes` and listen
 * for `onChange`. Each completed gesture fires `onChange` with the full
 * post-gesture state.
 */
@Component({
  selector: 'div[mol-whiteboard-canvas]',
  standalone: true,
  inputs: [
    'strokes',
    'shapes',
    'stickyNotes',
    'onChange',
    'tool',
    'strokeColor',
    'strokeWidth',
    'stickyBackground',
    'width',
    'height',
    'initialViewport',
    'viewportLimits',
    'readOnly',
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
    '(pointerdown)': 'onSurfacePointerDown($event)',
  },
  template: `<div
    data-mol-id="canvas-surface-inner"
    [attr.data-canvas-zoom]="viewport().zoom"
    [attr.data-canvas-x]="viewport().x"
    [attr.data-canvas-y]="viewport().y"
    [style.position]="'absolute'"
    [style.top]="'0px'"
    [style.left]="'0px'"
    [style.transform-origin]="'0 0'"
    [style.transform]="innerTransform()"
    [style.width]="'0px'"
    [style.height]="'0px'"
  >
    <div
      data-mol-id="whiteboard-canvas-tool-layer"
      [attr.data-whiteboard-tool]="tool"
      [style.position]="'absolute'"
      [style.inset]="'0px'"
      [style.pointer-events]="toolPointerEvents()"
    >
      <svg
        data-mol-id="whiteboard-canvas-svg"
        [attr.width]="width"
        [attr.height]="height"
        [style.position]="'absolute'"
        [style.top]="'0px'"
        [style.left]="'0px'"
        [style.overflow]="'visible'"
        [style.pointer-events]="'none'"
      >
        @for (shape of renderShapes(); track shape.id) {
          @if (shape.kind === 'rect') {
            <rect
              data-mol-id="whiteboard-canvas-shape"
              [attr.data-shape-kind]="shape.kind"
              [attr.x]="bounds(shape).x"
              [attr.y]="bounds(shape).y"
              [attr.width]="bounds(shape).width"
              [attr.height]="bounds(shape).height"
              [attr.stroke]="shape.stroke"
              [attr.stroke-width]="shape.strokeWidth"
              [attr.fill]="shape.fill ?? 'none'"
            ></rect>
          } @else if (shape.kind === 'ellipse') {
            <ellipse
              data-mol-id="whiteboard-canvas-shape"
              [attr.data-shape-kind]="shape.kind"
              [attr.cx]="bounds(shape).x + bounds(shape).width / 2"
              [attr.cy]="bounds(shape).y + bounds(shape).height / 2"
              [attr.rx]="bounds(shape).width / 2"
              [attr.ry]="bounds(shape).height / 2"
              [attr.stroke]="shape.stroke"
              [attr.stroke-width]="shape.strokeWidth"
              [attr.fill]="shape.fill ?? 'none'"
            ></ellipse>
          } @else {
            <path
              data-mol-id="whiteboard-canvas-shape"
              [attr.data-shape-kind]="shape.kind"
              [attr.d]="shapePath(shape)"
              [attr.stroke]="shape.stroke"
              [attr.stroke-width]="shape.strokeWidth"
              [attr.fill]="'none'"
              [attr.stroke-linecap]="'round'"
              [attr.stroke-linejoin]="'round'"
            ></path>
          }
        }
        @for (stroke of renderStrokes(); track stroke.id) {
          <path
            data-mol-id="whiteboard-canvas-stroke"
            [attr.data-stroke-kind]="stroke.kind"
            [attr.d]="strokePath(stroke)"
            [attr.stroke]="stroke.color"
            [attr.stroke-width]="stroke.width"
            [attr.fill]="'none'"
            [attr.stroke-linecap]="'round'"
            [attr.stroke-linejoin]="'round'"
            [attr.opacity]="stroke.kind === 'eraser' ? 0.4 : 1"
          ></path>
        }
      </svg>
      @for (note of stickyNotes; track note.id) {
        <div
          data-mol-id="whiteboard-canvas-sticky"
          [class]="stickyClasses()"
          [style.position]="'absolute'"
          [style.left.px]="note.position.x"
          [style.top.px]="note.position.y"
          [style.width.px]="note.width"
          [style.height.px]="note.height"
          [style.background]="note.background"
          [style.color]="note.color"
          [style.padding]="'8px'"
          [style.box-sizing]="'border-box'"
          [style.white-space]="'pre-wrap'"
          [style.overflow]="'hidden'"
          [style.pointer-events]="'none'"
          [textContent]="note.text"
        ></div>
      }
    </div>
    <ng-content></ng-content>
  </div>`,
})
export class WhiteboardCanvas implements OnInit, OnDestroy {
  /** Free-form strokes (pen / marker / eraser) currently on the board. */
  strokes: WhiteboardStroke[] = []
  /** Vector shapes on the board. */
  shapes: WhiteboardShape[] = []
  /** Sticky notes / text boxes on the board. */
  stickyNotes: WhiteboardStickyNote[] = []
  /** Called when a gesture mutates the board (React's `onChange`). */
  onChange?: (change: WhiteboardChange) => void
  /** Active drawing tool. */
  tool: WhiteboardTool = 'pen'
  /** Optional override for in-flight stroke color. */
  strokeColor?: string
  /** Optional override for stroke width. */
  strokeWidth?: number
  /** Optional sticky-note background override. */
  stickyBackground?: string
  /** Surface width in CSS pixels. */
  width!: number
  /** Surface height in CSS pixels. */
  height!: number
  /** Optional initial viewport (read once, like React's `useState` seed). */
  initialViewport?: CanvasViewport
  /** Optional viewport clamping limits. */
  viewportLimits?: ViewportLimits
  /** If true, every drawing tool is disabled (background pan still works). */
  readOnly?: boolean
  /** Optional aria-label override (defaults to a translated label). */
  ariaLabel?: string
  /** Extra classes merged onto the wrapper. */
  className?: string

  /** The host element (this component's root), for pointer coordinates. */
  private readonly host = inject<ElementRef<HTMLDivElement>>(ElementRef)
  /** Reactive translation. */
  private readonly i18n = useTranslation()

  private readonly viewportState = signal<CanvasViewport>(DEFAULT_VIEWPORT)
  private readonly draft = signal<WhiteboardDraft | null>(null)
  private readonly draw = createWhiteboardInteraction(
    () => ({
      viewport: this.viewport(),
      tool: this.tool,
      readOnly: this.readOnly,
      strokeColor: this.strokeColor,
      strokeWidth: this.strokeWidth,
      stickyBackground: this.stickyBackground,
      strokes: this.strokes,
      shapes: this.shapes,
      stickyNotes: this.stickyNotes,
      onChange: this.onChange,
    }),
    (next) => this.draft.set(next),
    () => this.i18n.t('whiteboard.stickyNote.placeholder', {}, { defaultValue: 'New note' }),
  )
  private readonly gesture = createWebDrag({
    drag: createCanvasSurfaceDrag(() => ({
      contentDrag: this.toolPointerEvents() === 'auto' ? this.draw : undefined,
      panBy: (x, y) =>
        this.viewportState.set(panViewport(this.viewport(), { x, y }, this.viewportLimits)),
    })),
    zoom: {
      wheel: 'all',
      onZoom: (sample) => {
        const { factor, from, at } = canvasZoomSample(sample, 1.1)
        this.viewportState.set(zoomViewport(this.viewport(), factor, from, at, this.viewportLimits))
      },
    },
  })

  /**
   * Seeds the viewport from the initial one, once (React's `useState` seed):
   * inputs are set before this hook runs.
   */
  ngOnInit(): void {
    this.viewportState.set(this.initialViewport ?? DEFAULT_VIEWPORT)
    this.gesture.attach(this.host.nativeElement)
  }

  /** Releases the surface's gesture and wheel listeners on unmount. */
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
   * The current viewport.
   *
   * @returns The viewport.
   */
  viewport(): CanvasViewport {
    return this.viewportState()
  }

  /**
   * Computes the wrapper class list (the base surface's plus the caller's).
   *
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().position('relative'), this.cm().surfaceSecondary, this.className)
  }

  /**
   * The sticky note's class list (React's `cm.cn(cm.position('absolute'))`).
   *
   * @returns The class string.
   */
  stickyClasses(): string {
    return this.cm().cn(this.cm().position('absolute'))
  }

  /**
   * The inner layer's transform (canvas-space children).
   *
   * @returns The CSS transform string.
   */
  innerTransform(): string {
    const vp = this.viewport()
    return `scale(${vp.zoom}) translate(${-vp.x}px, ${-vp.y}px)`
  }

  /**
   * The tool layer's `pointer-events` (only an active tool intercepts).
   *
   * @returns `'none'` or `'auto'`.
   */
  toolPointerEvents(): string {
    return this.tool === 'select' || this.readOnly ? 'none' : 'auto'
  }

  /**
   * The accessible name of the surface.
   *
   * @returns The label.
   */
  resolvedAriaLabel(): string {
    return (
      this.ariaLabel ??
      this.i18n.t('whiteboard.aria.canvas', {}, { defaultValue: 'Whiteboard canvas' })
    )
  }

  /**
   * All committed strokes plus the in-flight stroke for live preview.
   *
   * @returns The strokes to render.
   */
  renderStrokes(): WhiteboardStroke[] {
    const active = this.draft()
    return active?.type === 'stroke' ? [...this.strokes, active.value] : this.strokes
  }

  /**
   * All committed shapes plus the in-flight shape for live preview.
   *
   * @returns The shapes to render.
   */
  renderShapes(): WhiteboardShape[] {
    const active = this.draft()
    return active?.type === 'shape' ? [...this.shapes, active.value] : this.shapes
  }

  /**
   * The axis-aligned bounds of a shape.
   *
   * @param shape - The shape.
   * @returns Its canvas-space bounds.
   */
  bounds(shape: WhiteboardShape): { x: number; y: number; width: number; height: number } {
    return shapeBounds(shape)
  }

  /**
   * The SVG path data of a line / arrow shape.
   *
   * @param shape - The shape.
   * @returns Its path data.
   */
  shapePath(shape: WhiteboardShape): string {
    return buildShapePath(shape)
  }

  /**
   * The SVG path data of a free-form stroke.
   *
   * @param stroke - The stroke.
   * @returns Its path data.
   */
  strokePath(stroke: WhiteboardStroke): string {
    return buildStrokePath(stroke.points)
  }

  /**
   * Offers a press to the same outer-frame owner for drawing, panning and zooming.
   *
   * @param event - The bubbling pointer press.
   */
  onSurfacePointerDown(event: PointerEvent): void {
    const host = this.host.nativeElement
    if (this.toolPointerEvents() === 'auto' || event.target === host) {
      this.gesture.start(host, event)
    }
  }
}
