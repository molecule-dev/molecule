/**
 * Solid whiteboard canvas: the Solid counterpart of
 * `@molecule/app-whiteboard-canvas-react`'s `<WhiteboardCanvas>` — the same
 * props (React names), the same ClassMap classes, the same inline geometry and
 * the same DOM for the same input.
 *
 * @module
 */

import { type Component, createSignal, For, type JSX, Match, Switch } from 'solid-js'

import {
  createWhiteboardInteraction,
  type WhiteboardDraft,
} from '@molecule/app-canvas-logic/whiteboard'
import {
  CanvasSurface,
  type CanvasViewport,
  type ViewportLimits,
} from '@molecule/app-feature-canvas-solid'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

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
  children?: JSX.Element
}

/** A stable record per rendered element id, so Solid's `For` keys by id. */
interface KeyedRow {
  /** The element's id (React's `key`). */
  id: string
}

/**
 * Keeps one stable record per element id, in the current list's order (React
 * keys each rendered element by its id; Solid's `For` keys by reference, so the
 * record for an id is created once and reused — a re-passed or reversed array
 * moves/keeps the rendered node like React).
 *
 * @param rows - The map of records seen so far.
 * @param ids - The current list's ids, in order.
 * @returns The current list's records.
 */
function keyedRows(rows: Map<string, KeyedRow>, ids: string[]): KeyedRow[] {
  const seen = new Set<string>()
  const list = ids.map((id) => {
    seen.add(id)
    let row = rows.get(id)
    if (!row) {
      row = { id }
      rows.set(id, row)
    }
    return row
  })
  for (const id of [...rows.keys()]) if (!seen.has(id)) rows.delete(id)
  return list
}

/**
 * Whiteboard canvas — pen / marker / eraser / sticky-note / line /
 * arrow / shape / text tools layered on top of {@link CanvasSurface}
 * from `@molecule/app-feature-canvas-solid`.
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
 * @returns The rendered whiteboard canvas.
 */
export const WhiteboardCanvas: Component<WhiteboardCanvasProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()

  // React's `useState` seed: the initial viewport is read once, so a later
  // `initialViewport` prop never resets the viewport.
  const [viewport, setViewport] = createSignal<CanvasViewport>(
    props.initialViewport ?? { x: 0, y: 0, zoom: 1 },
  )

  const [draft, setDraft] = createSignal<WhiteboardDraft | null>(null)
  const draw = createWhiteboardInteraction(
    () => ({ ...props, viewport: viewport() }),
    setDraft,
    () => t('whiteboard.stickyNote.placeholder', {}, { defaultValue: 'New note' }),
  )
  const drawing = (): boolean => props.tool !== 'select' && !props.readOnly

  // Stable per-id records, so the rendered elements are keyed by id.
  const strokeRows = new Map<string, KeyedRow>()
  const shapeRows = new Map<string, KeyedRow>()
  const stickyRows = new Map<string, KeyedRow>()

  const renderStrokes = (): WhiteboardStroke[] => {
    const active = draft()
    return active?.type === 'stroke' ? [...props.strokes, active.value] : props.strokes
  }
  const renderShapes = (): WhiteboardShape[] => {
    const active = draft()
    return active?.type === 'shape' ? [...props.shapes, active.value] : props.shapes
  }
  const strokeIds = (): string[] => renderStrokes().map((stroke) => stroke.id)
  const shapeIds = (): string[] => renderShapes().map((shape) => shape.id)
  const stickyIds = (): string[] => props.stickyNotes.map((note) => note.id)

  const strokeById = (id: string): WhiteboardStroke | undefined =>
    renderStrokes().find((stroke) => stroke.id === id)
  const shapeById = (id: string): WhiteboardShape | undefined =>
    renderShapes().find((shape) => shape.id === id)
  const stickyById = (id: string): WhiteboardStickyNote | undefined =>
    props.stickyNotes.find((note) => note.id === id)

  const resolvedAriaLabel = (): string =>
    props.ariaLabel ?? t('whiteboard.aria.canvas', {}, { defaultValue: 'Whiteboard canvas' })

  return (
    <CanvasSurface
      viewport={viewport()}
      contentDrag={drawing() ? draw : undefined}
      onViewportChange={(next) => setViewport(next)}
      width={props.width}
      height={props.height}
      limits={props.viewportLimits}
      ariaLabel={resolvedAriaLabel()}
      className={cm.cn(cm.surfaceSecondary, props.className)}
    >
      <div
        data-mol-id="whiteboard-canvas-tool-layer"
        data-whiteboard-tool={props.tool}
        style={{
          position: 'absolute',
          inset: '0px',
          // Only intercept events when a tool is active (incl. sticky/text).
          'pointer-events': drawing() ? 'auto' : 'none',
        }}
      >
        <svg
          data-mol-id="whiteboard-canvas-svg"
          width={props.width}
          height={props.height}
          // Render in canvas-space; the parent's CSS transform handles
          // pan + zoom, so we use the natural canvas coordinate system.
          style={{
            position: 'absolute',
            top: '0px',
            left: '0px',
            overflow: 'visible',
            'pointer-events': 'none',
          }}
        >
          <For each={keyedRows(shapeRows, shapeIds())}>
            {(row) => {
              const shape = (): WhiteboardShape => shapeById(row.id) as WhiteboardShape
              const bounds = (): { x: number; y: number; width: number; height: number } =>
                shapeBounds(shape())
              return (
                <Switch>
                  <Match when={shape().kind === 'rect'}>
                    <rect
                      data-mol-id="whiteboard-canvas-shape"
                      data-shape-kind={shape().kind}
                      x={bounds().x}
                      y={bounds().y}
                      width={bounds().width}
                      height={bounds().height}
                      stroke={shape().stroke}
                      stroke-width={shape().strokeWidth}
                      fill={shape().fill ?? 'none'}
                    />
                  </Match>
                  <Match when={shape().kind === 'ellipse'}>
                    <ellipse
                      data-mol-id="whiteboard-canvas-shape"
                      data-shape-kind={shape().kind}
                      cx={bounds().x + bounds().width / 2}
                      cy={bounds().y + bounds().height / 2}
                      rx={bounds().width / 2}
                      ry={bounds().height / 2}
                      stroke={shape().stroke}
                      stroke-width={shape().strokeWidth}
                      fill={shape().fill ?? 'none'}
                    />
                  </Match>
                  <Match when={true}>
                    <path
                      data-mol-id="whiteboard-canvas-shape"
                      data-shape-kind={shape().kind}
                      d={buildShapePath(shape())}
                      stroke={shape().stroke}
                      stroke-width={shape().strokeWidth}
                      fill="none"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </Match>
                </Switch>
              )
            }}
          </For>
          <For each={keyedRows(strokeRows, strokeIds())}>
            {(row) => {
              const stroke = (): WhiteboardStroke => strokeById(row.id) as WhiteboardStroke
              return (
                <path
                  data-mol-id="whiteboard-canvas-stroke"
                  data-stroke-kind={stroke().kind}
                  d={buildStrokePath(stroke().points)}
                  stroke={stroke().color}
                  stroke-width={stroke().width}
                  fill="none"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  opacity={stroke().kind === 'eraser' ? 0.4 : 1}
                />
              )
            }}
          </For>
        </svg>
        <For each={keyedRows(stickyRows, stickyIds())}>
          {(row) => {
            const note = (): WhiteboardStickyNote => stickyById(row.id) as WhiteboardStickyNote
            return (
              <div
                data-mol-id="whiteboard-canvas-sticky"
                class={cm.cn(cm.position('absolute'))}
                style={{
                  position: 'absolute',
                  left: `${note().position.x}px`,
                  top: `${note().position.y}px`,
                  width: `${note().width}px`,
                  height: `${note().height}px`,
                  background: note().background,
                  color: note().color,
                  padding: '8px',
                  'box-sizing': 'border-box',
                  'white-space': 'pre-wrap',
                  overflow: 'hidden',
                  'pointer-events': 'none',
                }}
              >
                {note().text}
              </div>
            )
          }}
        </For>
      </div>
      {props.children}
    </CanvasSurface>
  )
}
