/** The draft and commit policy shared by the five whiteboard bindings. */

import { createCanvasInteraction } from './interaction.js'
import type { CanvasViewport, Point } from './types.js'
import { screenToCanvas } from './viewport.js'
import {
  defaultShapeStyle,
  defaultStickyNoteStyle,
  defaultStrokeColor,
  defaultStrokeWidth,
  generateWhiteboardId,
  shapeBounds,
} from './whiteboard-strokes.js'
import type {
  WhiteboardShape,
  WhiteboardSnapshot,
  WhiteboardStroke,
  WhiteboardTool,
} from './whiteboard-types.js'

/** Preview of a stroke or shape before it is committed to the document. */
export type WhiteboardDraft =
  { type: 'stroke'; value: WhiteboardStroke } | { type: 'shape'; value: WhiteboardShape }

/** The current tool, document, viewport, and overrides in the owning binding. */
export interface WhiteboardInteractionState extends WhiteboardSnapshot {
  /** The current world origin and zoom of the untransformed input frame. */
  viewport: CanvasViewport
  /** The selected tool. Select mode leaves the contact available for pan. */
  tool: WhiteboardTool
  /** Whether edits are disabled. */
  readOnly?: boolean
  /** Color override for a new stroke or shape. */
  strokeColor?: string
  /** Width override for a new stroke or shape. */
  strokeWidth?: number
  /** Background override for a new note. */
  stickyBackground?: string
  /** Receives the entire post-edit document. */
  onChange?(change: WhiteboardSnapshot): void
}

/** Whiteboard editing through one acquired contact on the untransformed surface. */
export interface WhiteboardInteraction {
  /** Starts a draft or places a note from a frame-local sample. */
  onStart(point: Point): void
  /** Extends the draft from a frame-local sample. */
  onMove(point: Point): void
  /** Commits the acquired draft on release. */
  onEnd(): void
  /** Commits the acquired draft on cancellation with the last reliable sample. */
  onCancel(): void
}

/**
 * Creates editing callbacks for a surface that owns input capture and coordinates.
 * A termination consumes the draft before invoking the consumer so a reentrant or
 * duplicate terminal notification cannot commit it again.
 *
 * @param read - Reads the binding's latest tool state, viewport and document.
 * @param preview - Publishes the in-flight draft to the binding's reactive state.
 * @param placeholder - Supplies localized content for a new note.
 * @returns Callbacks for the surface's drag contract.
 */
export function createWhiteboardInteraction(
  read: () => WhiteboardInteractionState,
  preview: (draft: WhiteboardDraft | null) => void,
  placeholder: () => string,
): WhiteboardInteraction {
  const activity = createCanvasInteraction<{ draft: WhiteboardDraft }>()

  /** Acquires the draft and publishes its first preview. */
  function begin(draft: WhiteboardDraft): void {
    if (activity.begin({ draft })) preview(draft)
  }

  /** Picks the active tool and converts the first sample into world space. */
  function onStart(local: Point): void {
    const options = read()
    const { tool, readOnly, viewport, strokeColor, strokeWidth } = options
    if (readOnly || tool === 'select' || activity.active) return
    const point = screenToCanvas(local, viewport)
    const id = generateWhiteboardId()

    if (tool === 'pen' || tool === 'marker' || tool === 'eraser') {
      begin({
        type: 'stroke',
        value: {
          id,
          kind: tool,
          points: [point],
          color: strokeColor ?? defaultStrokeColor(tool),
          width: strokeWidth ?? defaultStrokeWidth(tool),
        },
      })
      return
    }

    if (tool === 'sticky' || tool === 'text') {
      const note = defaultStickyNoteStyle()
      options.onChange?.({
        strokes: options.strokes,
        shapes: options.shapes,
        stickyNotes: [
          ...options.stickyNotes,
          {
            id,
            position: { x: point.x - note.width / 2, y: point.y - note.height / 2 },
            width: note.width,
            height: note.height,
            text: placeholder(),
            background:
              options.stickyBackground ?? (tool === 'text' ? 'transparent' : note.background),
            color: note.color,
          },
        ],
      })
      return
    }

    const style = defaultShapeStyle(tool)
    begin({
      type: 'shape',
      value: {
        id,
        kind: tool,
        from: point,
        to: point,
        stroke: strokeColor ?? style.stroke,
        strokeWidth: strokeWidth ?? style.strokeWidth,
        fill: style.fill,
      },
    })
  }

  /** Updates the acquired draft from the latest frame-local sample. */
  function onMove(local: Point): void {
    const active = activity.active
    if (!active) return
    const point = screenToCanvas(local, read().viewport)
    const draft = active.draft
    active.draft =
      draft.type === 'stroke'
        ? { type: 'stroke', value: { ...draft.value, points: [...draft.value.points, point] } }
        : { type: 'shape', value: { ...draft.value, to: point } }
    preview(active.draft)
  }

  /** Clears the draft before emitting the finished edit. */
  function finish(): void {
    const active = activity.take()
    if (!active) return
    preview(null)
    const { strokes, shapes, stickyNotes, onChange } = read()
    const draft = active.draft
    if (draft.type === 'stroke') {
      onChange?.({ strokes: [...strokes, draft.value], shapes, stickyNotes })
      return
    }
    const { width, height } = shapeBounds(draft.value)
    if (width >= 1 || height >= 1) {
      onChange?.({ strokes, shapes: [...shapes, draft.value], stickyNotes })
    }
  }

  return { onStart, onMove, onEnd: finish, onCancel: finish }
}
