/** Public whiteboard geometry helpers. */

export type {
  WhiteboardShape,
  WhiteboardShapeKind,
  WhiteboardStickyNote,
  WhiteboardStroke,
  WhiteboardStrokeKind,
} from './types.js'
export {
  applyEraserStrokes,
  buildShapePath,
  buildStrokePath,
  defaultShapeStyle,
  defaultStickyNoteStyle,
  defaultStrokeColor,
  defaultStrokeWidth,
  generateWhiteboardId,
  segmentsIntersect,
  shapeBounds,
  strokeIntersectsPath,
} from '@molecule/app-canvas-logic/whiteboard'
