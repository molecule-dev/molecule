/**
 * Vue whiteboard canvas: the Vue counterpart of
 * `@molecule/app-whiteboard-canvas-react`'s `<WhiteboardCanvas>` — the same
 * props (React names), the same ClassMap classes, the same inline geometry and
 * the same DOM for the same input.
 *
 * @module
 */

import {
  defineComponent,
  h,
  type PropType,
  ref,
  shallowRef,
  type VNode,
  type VNodeChild,
} from 'vue'

import {
  createWhiteboardInteraction,
  type WhiteboardDraft,
} from '@molecule/app-canvas-logic/whiteboard'
import {
  CanvasSurface,
  type CanvasViewport,
  type ViewportLimits,
} from '@molecule/app-feature-canvas-vue'
import { getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import { buildShapePath, buildStrokePath, shapeBounds } from './strokes.js'
import type {
  WhiteboardShape,
  WhiteboardStickyNote,
  WhiteboardStroke,
  WhiteboardTool,
} from './types.js'

/** `onChange` payload for {@link WhiteboardCanvas}. */
export interface WhiteboardChange {
  /** Updated stroke list (controlled). */
  strokes: WhiteboardStroke[]
  /** Updated shape list (controlled). */
  shapes: WhiteboardShape[]
  /** Updated sticky-note list (controlled). */
  stickyNotes: WhiteboardStickyNote[]
}

/** {@link WhiteboardCanvas} props. */
export interface WhiteboardCanvasProps {
  /**
   * Free-form strokes (pen / marker / eraser) currently on the board.
   * Controlled — feed back through `onChange`.
   */
  strokes: WhiteboardStroke[]
  /** Vector shapes on the board. Controlled. */
  shapes: WhiteboardShape[]
  /** Sticky notes / text boxes on the board. Controlled. */
  stickyNotes: WhiteboardStickyNote[]
  /**
   * Called whenever the user finishes a tool gesture that mutates the
   * board (stroke ended, shape committed, sticky placed). The payload
   * is the COMPLETE post-gesture state — replace your local arrays
   * with it.
   */
  onChange: (change: WhiteboardChange) => void
  /** Active drawing tool. */
  tool: WhiteboardTool
  /**
   * Optional override for in-flight stroke color (pen / marker only).
   * If omitted, uses {@link defaultStrokeColor} for the tool.
   */
  strokeColor?: string
  /** Optional override for stroke width. */
  strokeWidth?: number
  /**
   * Optional sticky-note background color override (used by the
   * sticky tool when placing a new note).
   */
  stickyBackground?: string
  /** Surface width in CSS pixels. */
  width: number
  /** Surface height in CSS pixels. */
  height: number
  /** Optional initial viewport (uncontrolled CanvasSurface viewport). */
  initialViewport?: CanvasViewport
  /** Optional viewport clamping limits forwarded to `<CanvasSurface>`. */
  viewportLimits?: ViewportLimits
  /**
   * If true, every drawing tool is disabled (background pan still
   * works). Useful for read-only viewers / playback mode.
   */
  readOnly?: boolean
  /** Optional aria-label override (defaults to a translated label). */
  ariaLabel?: string
  /** Extra classes merged onto the wrapper. */
  className?: string
  /** Optional composable child content rendered inside the canvas layer after the tool layer. */
  children?: VNodeChild
}

/**
 * Whiteboard canvas — pen / marker / eraser / sticky-note / line /
 * arrow / shape / text tools layered on top of {@link CanvasSurface}
 * from `@molecule/app-feature-canvas-vue`.
 *
 * Pan + zoom are delegated entirely to the base — this component only
 * handles tool-specific pointer-event interpretation and rendering of
 * strokes, shapes, and sticky notes inside the canvas-space inner
 * layer. All styling goes through `getClassMap()`; all user-facing
 * text goes through `t()` — both per molecule architecture rules.
 *
 * Controlled state model: pass `strokes` / `shapes` / `stickyNotes`
 * and listen for `onChange`. Each completed gesture fires `onChange`
 * with the full post-gesture state.
 *
 * @param props - Component props (see {@link WhiteboardCanvasProps}).
 * @returns The whiteboard canvas component.
 */
export const WhiteboardCanvas = defineComponent({
  name: 'WhiteboardCanvas',
  props: {
    strokes: { type: Array as PropType<WhiteboardStroke[]>, required: true },
    shapes: { type: Array as PropType<WhiteboardShape[]>, required: true },
    stickyNotes: { type: Array as PropType<WhiteboardStickyNote[]>, required: true },
    onChange: {
      type: Function as PropType<(change: WhiteboardChange) => void>,
      required: true,
    },
    tool: { type: String as PropType<WhiteboardTool>, required: true },
    strokeColor: { type: String, default: undefined },
    strokeWidth: { type: Number, default: undefined },
    stickyBackground: { type: String, default: undefined },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    initialViewport: { type: Object as PropType<CanvasViewport>, default: undefined },
    viewportLimits: { type: Object as PropType<ViewportLimits>, default: undefined },
    readOnly: { type: Boolean, default: false },
    ariaLabel: { type: String, default: undefined },
    className: { type: String, default: undefined },
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()

    // React's `useState` seed: the initial viewport is read once, so a later
    // `initialViewport` prop never resets the viewport.
    const viewport = ref<CanvasViewport>(props.initialViewport ?? { x: 0, y: 0, zoom: 1 })

    const draft = shallowRef<WhiteboardDraft | null>(null)
    const draw = createWhiteboardInteraction(
      () => ({ ...props, viewport: viewport.value }),
      (next) => {
        draft.value = next
      },
      () => t('whiteboard.stickyNote.placeholder', {}, { defaultValue: 'New note' }),
    )

    return (): VNode => {
      // All committed strokes plus the in-flight stroke for live preview.
      const active = draft.value
      const renderStrokes =
        active?.type === 'stroke' ? [...props.strokes, active.value] : props.strokes
      const renderShapes = active?.type === 'shape' ? [...props.shapes, active.value] : props.shapes

      const innerStyle = {
        position: 'absolute',
        inset: '0px',
        // Only intercept events when a tool is active (incl. sticky/text).
        pointerEvents: props.tool === 'select' || props.readOnly ? 'none' : 'auto',
      }

      const resolvedAriaLabel =
        props.ariaLabel ?? t('whiteboard.aria.canvas', {}, { defaultValue: 'Whiteboard canvas' })

      const svgStyle = {
        position: 'absolute',
        top: '0px',
        left: '0px',
        overflow: 'visible',
        pointerEvents: 'none',
      }

      const shapeNodes = renderShapes.map((shape): VNode => {
        if (shape.kind === 'rect') {
          const b = shapeBounds(shape)
          return h('rect', {
            key: shape.id,
            'data-mol-id': 'whiteboard-canvas-shape',
            'data-shape-kind': shape.kind,
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
            stroke: shape.stroke,
            'stroke-width': shape.strokeWidth,
            fill: shape.fill ?? 'none',
          })
        }
        if (shape.kind === 'ellipse') {
          const b = shapeBounds(shape)
          return h('ellipse', {
            key: shape.id,
            'data-mol-id': 'whiteboard-canvas-shape',
            'data-shape-kind': shape.kind,
            cx: b.x + b.width / 2,
            cy: b.y + b.height / 2,
            rx: b.width / 2,
            ry: b.height / 2,
            stroke: shape.stroke,
            'stroke-width': shape.strokeWidth,
            fill: shape.fill ?? 'none',
          })
        }
        return h('path', {
          key: shape.id,
          'data-mol-id': 'whiteboard-canvas-shape',
          'data-shape-kind': shape.kind,
          d: buildShapePath(shape),
          stroke: shape.stroke,
          'stroke-width': shape.strokeWidth,
          fill: 'none',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        })
      })

      const strokeNodes = renderStrokes.map((stroke): VNode =>
        h('path', {
          key: stroke.id,
          'data-mol-id': 'whiteboard-canvas-stroke',
          'data-stroke-kind': stroke.kind,
          d: buildStrokePath(stroke.points),
          stroke: stroke.color,
          'stroke-width': stroke.width,
          fill: 'none',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          opacity: stroke.kind === 'eraser' ? 0.4 : 1,
        }),
      )

      const stickyNodes = props.stickyNotes.map((note): VNode =>
        h(
          'div',
          {
            key: note.id,
            'data-mol-id': 'whiteboard-canvas-sticky',
            class: cm.cn(cm.position('absolute')),
            style: {
              position: 'absolute',
              left: `${note.position.x}px`,
              top: `${note.position.y}px`,
              width: `${note.width}px`,
              height: `${note.height}px`,
              background: note.background,
              color: note.color,
              padding: '8px',
              boxSizing: 'border-box',
              whiteSpace: 'pre-wrap',
              overflow: 'hidden',
              pointerEvents: 'none',
            },
          },
          [note.text],
        ),
      )

      const defaultChildren = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []

      return h(
        CanvasSurface,
        {
          viewport: viewport.value,
          contentDrag: props.tool === 'select' || props.readOnly ? undefined : draw,
          onViewportChange: (next: CanvasViewport) => {
            viewport.value = next
          },
          width: props.width,
          height: props.height,
          limits: props.viewportLimits,
          ariaLabel: resolvedAriaLabel,
          className: cm.cn(cm.surfaceSecondary, props.className),
        },
        () => [
          h(
            'div',
            {
              'data-mol-id': 'whiteboard-canvas-tool-layer',
              'data-whiteboard-tool': props.tool,
              style: innerStyle,
            },
            [
              h(
                'svg',
                {
                  'data-mol-id': 'whiteboard-canvas-svg',
                  width: props.width,
                  height: props.height,
                  // Render in canvas-space; the parent's CSS transform handles
                  // pan + zoom, so we use the natural canvas coordinate system.
                  style: svgStyle,
                },
                [...shapeNodes, ...strokeNodes],
              ),
              ...stickyNodes,
            ],
          ),
          ...defaultChildren,
        ],
      )
    }
  },
})
