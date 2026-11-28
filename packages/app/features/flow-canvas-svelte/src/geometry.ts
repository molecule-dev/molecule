import * as geometry from '@molecule/app-canvas-logic/flow'

import type { FlowEdge, FlowNode, FlowPoint } from './types.js'

/**
 * Pure geometry helpers used by `<FlowCanvas>`. Extracted so the math is
 * unit-testable without React / jsdom.
 *
 * @module
 */

/** Default node width when `node.width` is unset. */
export const DEFAULT_NODE_WIDTH = geometry.DEFAULT_NODE_WIDTH
/** Default node height when `node.height` is unset. */
export const DEFAULT_NODE_HEIGHT = geometry.DEFAULT_NODE_HEIGHT

/**
 * World-space coordinates of a node's default source port (right edge,
 * vertically centred). Used when `edge.sourceHandle` is unset.
 *
 * @param node - The source node.
 * @returns Centre-right anchor point in world coordinates.
 */
export function defaultSourcePort(node: FlowNode): FlowPoint {
  return geometry.defaultSourcePort(node)
}

/**
 * World-space coordinates of a node's default target port (left edge,
 * vertically centred). Used when `edge.targetHandle` is unset.
 *
 * @param node - The target node.
 * @returns Centre-left anchor point in world coordinates.
 */
export function defaultTargetPort(node: FlowNode): FlowPoint {
  return geometry.defaultTargetPort(node)
}

/**
 * Build a smooth horizontal cubic-Bezier SVG path between two world
 * points, with handles tugged horizontally for a "flow chart" feel.
 *
 * @param a - Start point (source).
 * @param b - End point (target).
 * @returns SVG `d` attribute string.
 */
export function bezierPath(a: FlowPoint, b: FlowPoint): string {
  return geometry.bezierPath(a, b)
}

/**
 * Move a single node to a new absolute position (immutably).
 *
 * @param nodes - Current node list.
 * @param id - Node id to move.
 * @param position - New world-space top-left.
 * @returns New node array (same length, with the matching node updated).
 */
export function moveNode(nodes: FlowNode[], id: string, position: FlowPoint): FlowNode[] {
  return geometry.moveNode(nodes, id, position)
}

/**
 * Apply a delta (in world units) to a node's position.
 *
 * @param nodes - Current node list.
 * @param id - Node id to translate.
 * @param dx - Horizontal delta.
 * @param dy - Vertical delta.
 * @returns New node array.
 */
export function translateNode(nodes: FlowNode[], id: string, dx: number, dy: number): FlowNode[] {
  return geometry.translateNode(nodes, id, dx, dy)
}

/**
 * Remove a node and any edges connected to it.
 *
 * @param nodes - Current node list.
 * @param edges - Current edge list.
 * @param id - Node id to remove.
 * @returns Pruned `{ nodes, edges }`.
 */
export function removeNode(
  nodes: FlowNode[],
  edges: FlowEdge[],
  id: string,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  return geometry.removeNode(nodes, edges, id)
}

/**
 * Remove a single edge by id (immutably).
 *
 * @param edges - Current edge list.
 * @param id - Edge id to drop.
 * @returns Filtered edge array.
 */
export function removeEdge(edges: FlowEdge[], id: string): FlowEdge[] {
  return geometry.removeEdge(edges, id)
}

/**
 * Append a new edge — guarding against self-loops and exact duplicates.
 *
 * @param edges - Current edge list.
 * @param edge - Candidate edge.
 * @returns New edge array; returns `edges` unchanged if the edge would
 *   self-loop or duplicate an existing source/target/handle pair.
 */
export function addEdge(edges: FlowEdge[], edge: FlowEdge): FlowEdge[] {
  return geometry.addEdge(edges, edge)
}

/**
 * Convert a screen-space pointer event coordinate into world-space
 * (canvas-local) coordinates given the current viewport pan + zoom and
 * the canvas element's bounding rect.
 *
 * @param clientX - Pointer event clientX.
 * @param clientY - Pointer event clientY.
 * @param rect - The canvas root's `getBoundingClientRect()`.
 * @param viewport - Current pan + zoom.
 * @returns World-space point.
 */
export function clientToWorld(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number },
  viewport: { x: number; y: number; zoom: number },
): FlowPoint {
  return geometry.clientToWorld(clientX, clientY, rect, viewport)
}
