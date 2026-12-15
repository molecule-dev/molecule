/**
 * Mind-map model and props for this framework binding.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { CanvasViewport } from '@molecule/app-canvas-logic'
import type { MindMapLayout, MindMapNode } from '@molecule/app-canvas-logic/mind-map'

export type {
  MindMapLayout,
  MindMapLayoutResult,
  MindMapNode,
} from '@molecule/app-canvas-logic/mind-map'

/** `<MindMapCanvas>` props — the React names, in Vue's idiom. */
export interface MindMapCanvasProps {
  /** Initial pan and zoom of the mind-map camera. */
  initialViewport?: CanvasViewport
  /**
   * Root of the mind-map tree. The canvas is fully-controlled when
   * `onChange` is supplied; otherwise the component manages its own
   * mirror.
   */
  root: MindMapNode
  /**
   * Optional change callback. When provided, the canvas runs in
   * controlled mode — every fold/edit/add-child mutation calls
   * `onChange(nextRoot)` and the parent decides whether to commit.
   */
  onChange?: (next: MindMapNode) => void
  /** Layout strategy. Defaults to `'radial'`. */
  layout?: MindMapLayout
  /** Width of the surface in CSS pixels. Defaults to `800`. */
  width?: number
  /** Height of the surface in CSS pixels. Defaults to `600`. */
  height?: number
  /** Node width in canvas units. Defaults to {@link DEFAULT_NODE_WIDTH}. */
  nodeWidth?: number
  /** Node height in canvas units. Defaults to {@link DEFAULT_NODE_HEIGHT}. */
  nodeHeight?: number
  /** Fired when a node is clicked (single click, no drag). */
  onNodeClick?: (node: MindMapNode) => void
  /**
   * Fired when a node's text is committed via inline edit. Receives the
   * node id and the new text. Useful for analytics / autosave.
   */
  onNodeEdit?: (id: string, text: string) => void
  /** Extra classes merged onto the outer wrapper. */
  className?: string
  /** Optional overlay or toolbar content rendered inside the outer wrapper after the canvas surface. */
  children?: Snippet | string
}
