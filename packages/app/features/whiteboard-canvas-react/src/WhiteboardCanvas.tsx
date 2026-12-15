import { type JSX, type ReactNode, useRef, useState } from 'react'

import {
  createWhiteboardInteraction,
  type WhiteboardDraft,
  type WhiteboardInteractionState,
} from '@molecule/app-canvas-logic/whiteboard'
import {
  CanvasSurface,
  type CanvasViewport,
  type ViewportLimits,
} from '@molecule/app-feature-canvas-react'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import {
  Box,
  Ellipse,
  Path,
  Rect,
  Svg,
  Text,
  useElementLayoutEffect,
} from '@molecule/app-ui-react/elements'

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
  children?: ReactNode
}

/**
 * React whiteboard canvas — pen / marker / eraser / sticky-note /
 * line / arrow / shape / text tools layered on top of
 * {@link CanvasSurface} from `@molecule/app-feature-canvas-react`.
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
 * @param props - Component props.
 * @returns The whiteboard canvas element.
 */
export function WhiteboardCanvas(props: WhiteboardCanvasProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const {
    strokes,
    shapes,
    stickyNotes,
    tool,
    width,
    height,
    initialViewport,
    viewportLimits,
    readOnly,
    ariaLabel,
    className,
    children,
  } = props

  const [currentViewport, setViewport] = useState<CanvasViewport>(
    () => initialViewport ?? { x: 0, y: 0, zoom: 1 },
  )
  const [draft, setDraft] = useState<WhiteboardDraft | null>(null)
  const state = useRef<WhiteboardInteractionState>({ ...props, viewport: currentViewport })
  const translation = useRef(t)
  useElementLayoutEffect(() => {
    state.current = { ...props, viewport: state.current.viewport }
    translation.current = t
  }, [props, t])
  const [draw] = useState(() =>
    createWhiteboardInteraction(
      () => state.current,
      setDraft,
      () =>
        translation.current('whiteboard.stickyNote.placeholder', {}, { defaultValue: 'New note' }),
    ),
  )
  const drawing = tool !== 'select' && !readOnly

  /** Delivers the new viewport to input immediately and schedules the matching render. */
  function updateViewport(next: CanvasViewport): void {
    state.current.viewport = next
    setViewport(next)
  }

  const resolvedAriaLabel =
    ariaLabel ?? t('whiteboard.aria.canvas', {}, { defaultValue: 'Whiteboard canvas' })

  // All committed strokes plus the in-flight stroke for live preview.
  const renderStrokes = draft?.type === 'stroke' ? [...strokes, draft.value] : strokes
  const renderShapes = draft?.type === 'shape' ? [...shapes, draft.value] : shapes
  const scale = currentViewport.zoom || 1

  return (
    <CanvasSurface
      viewport={currentViewport}
      onViewportChange={updateViewport}
      contentDrag={drawing ? draw : undefined}
      width={width}
      height={height}
      limits={viewportLimits}
      ariaLabel={resolvedAriaLabel}
      className={cm.cn(cm.surfaceSecondary, className)}
    >
      <Box
        as="div"
        data-mol-id="whiteboard-canvas-tool-layer"
        data-whiteboard-tool={tool}
        webStyle={{ position: 'absolute', inset: 0, pointerEvents: drawing ? 'auto' : 'none' }}
      >
        <Svg
          data-mol-id="whiteboard-canvas-svg"
          width={width}
          height={height}
          nativeViewport={{
            x: currentViewport.x,
            y: currentViewport.y,
            width: width / scale,
            height: height / scale,
            scale,
          }}
          webStyle={{
            position: 'absolute',
            top: 0,
            left: 0,
            overflow: 'visible',
            pointerEvents: 'none',
          }}
        >
          {renderShapes.map((shape) => {
            if (shape.kind === 'rect') {
              const b = shapeBounds(shape)
              return (
                <Rect
                  key={shape.id}
                  data-mol-id="whiteboard-canvas-shape"
                  data-shape-kind={shape.kind}
                  x={b.x}
                  y={b.y}
                  width={b.width}
                  height={b.height}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  fill={shape.fill ?? 'none'}
                />
              )
            }
            if (shape.kind === 'ellipse') {
              const b = shapeBounds(shape)
              return (
                <Ellipse
                  key={shape.id}
                  data-mol-id="whiteboard-canvas-shape"
                  data-shape-kind={shape.kind}
                  cx={b.x + b.width / 2}
                  cy={b.y + b.height / 2}
                  rx={b.width / 2}
                  ry={b.height / 2}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  fill={shape.fill ?? 'none'}
                />
              )
            }
            return (
              <Path
                key={shape.id}
                data-mol-id="whiteboard-canvas-shape"
                data-shape-kind={shape.kind}
                d={buildShapePath(shape)}
                stroke={shape.stroke}
                strokeWidth={shape.strokeWidth}
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )
          })}
          {renderStrokes.map((stroke) => (
            <Path
              key={stroke.id}
              data-mol-id="whiteboard-canvas-stroke"
              data-stroke-kind={stroke.kind}
              d={buildStrokePath(stroke.points)}
              stroke={stroke.color}
              strokeWidth={stroke.width}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={stroke.kind === 'eraser' ? 0.4 : 1}
            />
          ))}
        </Svg>
        {stickyNotes.map((note) => (
          <Text
            as="div"
            key={note.id}
            data-mol-id="whiteboard-canvas-sticky"
            className={cm.cn(cm.position('absolute'))}
            webStyle={{
              position: 'absolute',
              left: note.position.x,
              top: note.position.y,
              width: note.width,
              height: note.height,
              background: note.background,
              color: note.color,
              padding: 8,
              boxSizing: 'border-box',
              whiteSpace: 'pre-wrap',
              overflow: 'hidden',
              pointerEvents: 'none',
            }}
          >
            {note.text}
          </Text>
        ))}
      </Box>
      {children}
    </CanvasSurface>
  )
}
