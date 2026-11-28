/**
 * Graph commands and gesture ownership for Flow canvases.
 *
 * @module
 */

import {
  addEdge,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  defaultSourcePort,
  defaultTargetPort,
  FLOW_EDGE_HIT_WIDTH,
  FLOW_PORT_RADIUS,
  flowCurve,
  translateNode,
} from './flow-geometry.js'
import type { FlowChange, FlowEdge, FlowNode, FlowSelection, FlowViewport } from './flow-types.js'
import { type CanvasHitRegion, hitTestCanvas } from './geometry.js'
import { createCanvasInteraction } from './interaction.js'
import type { Point, Size } from './types.js'
import { screenToCanvas, screenTranslationToViewport, zoomFlowViewport } from './viewport.js'

export * from './flow-geometry.js'
export * from './flow-types.js'

/** Flow's initial screen translation and scale. */
export const DEFAULT_FLOW_VIEWPORT: FlowViewport = { x: 0, y: 0, zoom: 1 }

/** The preview of a connection before the owning contact releases. */
export interface FlowConnection {
  /** The source node. */
  sourceId: string
  /** The port at which the contact started, when named. */
  sourceHandle?: string
  /** The free end of the pending edge, in world coordinates. */
  pointer: Point
}

/** The current committed graph state and the binding's state setters. */
export interface FlowInteractionView extends FlowChange {
  /** The selection visible in this binding. */
  selection: FlowSelection
  /** The viewport currently used to render and place hits. */
  viewport: FlowViewport
  /** Empty-surface drags can pan unless disabled. */
  disablePan?: boolean
  /** Whether wheel and pinch are disabled. */
  disableZoom?: boolean
  /** Writes the new graph or reports it to the controlled caller. */
  commit(next: FlowChange): void
  /** Updates the selection before calling the node or edge callback. */
  select(selection: FlowSelection): void
  /** Reports selection of a node. */
  onNodeClick?(node: FlowNode): void
  /** Reports selection of an edge. */
  onEdgeClick?(edge: FlowEdge): void
  /** Updates the viewport. */
  updateViewport(viewport: FlowViewport): void
  /** Updates or clears the connection preview. */
  preview(connection: FlowConnection | null): void
}

/** A contact in the untransformed element frame. */
export interface FlowContact extends Point {
  /** Horizontal distance from the start, in screen units. */
  readonly dx: number
  /** Vertical distance from the start, in screen units. */
  readonly dy: number
  /** Clipping bounds of the outer frame, in screen units. */
  readonly bounds: Readonly<Size>
}

/** The interaction and graph commands used by each Flow binding. */
export interface FlowInteraction {
  /** Acquires a semantic target at contact down. */
  onStart(point: FlowContact): void
  /** Moves the acquired graph item, connection preview or viewport. */
  onMove(point: FlowContact): void
  /** Ends the active operation and resolves a connection at its release coordinates. */
  onEnd(point: FlowContact): void
  /** Clears the operation and any connection preview. */
  onCancel(): void
  /** Applies Flow's focal wheel or pinch transfer function. */
  onZoom(sample: Parameters<typeof zoomFlowViewport>[1]): void
  /** Selects a node from a keyboard or assistive activation. */
  selectNode(node: FlowNode): void
  /** Selects an edge from a non-pointer activation. */
  selectEdge(edge: FlowEdge): void
  /** Removes the current selection and incident edges, then clears selection. */
  deleteSelection(): void
}

type FlowTarget = { kind: 'node' | 'port'; node: FlowNode } | { kind: 'edge'; edge: FlowEdge }

type FlowOperation =
  | { kind: 'pan'; start: FlowViewport }
  | { kind: 'node'; id: string; last: Point }
  | { kind: 'port'; sourceId: string; sourceHandle?: string }
  | { kind: 'edge'; edge: FlowEdge }

/** Resolves node, visible port and painted edge geometry in the same order as the layers. */
function flowHit(point: Point, { nodes, edges }: FlowChange): FlowTarget | undefined {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const regions: CanvasHitRegion<FlowTarget>[] = []
  for (const edge of edges) {
    const source = byId.get(edge.source)
    const target = byId.get(edge.target)
    if (source && target) {
      regions.push({
        value: { kind: 'edge', edge },
        kind: 'edge',
        key: edge.id,
        shape: {
          kind: 'path',
          path: flowCurve(defaultSourcePort(source), defaultTargetPort(target)),
          width: FLOW_EDGE_HIT_WIDTH,
        },
      })
    }
  }
  for (const node of nodes) {
    const key = `node:${node.id}`
    const { x, y } = node.position
    const width = node.width ?? DEFAULT_NODE_WIDTH
    const height = node.height ?? DEFAULT_NODE_HEIGHT
    regions.push({
      value: { kind: 'node', node },
      kind: 'node',
      key,
      shape: { kind: 'rect', x, y, width, height },
    })
    const port = defaultSourcePort(node)
    regions.push({
      value: { kind: 'port', node },
      kind: 'port',
      key: `port:${node.id}`,
      ownerKey: key,
      shape: {
        kind: 'ellipse',
        cx: port.x,
        cy: port.y,
        rx: FLOW_PORT_RADIUS,
        ry: FLOW_PORT_RADIUS,
      },
    })
  }
  return hitTestCanvas(point, regions)
}

/** Converts one sample in the outer frame to world coordinates. */
function worldPoint(point: Point, viewport: FlowViewport): Point {
  return screenToCanvas(point, screenTranslationToViewport(viewport))
}

/** Does the ending sample still lie inside the painted viewport? */
function visibleRelease({ x, y, bounds }: FlowContact): boolean {
  return (
    (bounds.width <= 0 || (x >= 0 && x <= bounds.width)) &&
    (bounds.height <= 0 || (y >= 0 && y <= bounds.height))
  )
}

/**
 * Own one Flow gesture and its graph commands for a mounted surface.
 *
 * @param read - Reads the binding's latest committed state and callbacks.
 * @returns The callbacks to pass to the element input owner and its controls.
 */
export function createFlowInteraction(read: () => FlowInteractionView): FlowInteraction {
  const interaction = createCanvasInteraction<FlowOperation>()
  let lastStamp = 0

  /** Selects and notifies in the public order used by all Flow bindings. */
  function selectNode(node: FlowNode): void {
    const view = read()
    view.select({ nodeIds: [node.id], edgeIds: [] })
    view.onNodeClick?.(node)
  }

  /** Selects and reports the clicked edge. */
  function selectEdge(edge: FlowEdge): void {
    const view = read()
    view.select({ nodeIds: [], edgeIds: [edge.id] })
    view.onEdgeClick?.(edge)
  }

  return {
    onStart(point) {
      const view = read()
      const world = worldPoint(point, view.viewport)
      const target = flowHit(world, view)
      if (target?.kind === 'port') {
        const sourceId = target.node.id
        if (interaction.begin({ kind: 'port', sourceId }))
          view.preview({ sourceId, pointer: world })
      } else if (target?.kind === 'node') {
        if (interaction.begin({ kind: 'node', id: target.node.id, last: world }))
          selectNode(target.node)
      } else if (target?.kind === 'edge') {
        interaction.begin({ kind: 'edge', edge: target.edge })
      } else if (!view.disablePan && interaction.begin({ kind: 'pan', start: view.viewport })) {
        view.select({ nodeIds: [], edgeIds: [] })
      }
    },
    onMove(point) {
      const active = interaction.active
      if (!active || active.kind === 'edge') return
      const view = read()
      if (active.kind === 'pan') {
        const { start } = active
        view.updateViewport({ ...start, x: start.x + point.dx, y: start.y + point.dy })
        return
      }
      const world = worldPoint(point, view.viewport)
      if (active.kind === 'port') {
        view.preview({
          sourceId: active.sourceId,
          sourceHandle: active.sourceHandle,
          pointer: world,
        })
      } else {
        const dx = world.x - active.last.x
        const dy = world.y - active.last.y
        if (dx === 0 && dy === 0) return
        active.last = world
        view.commit({ nodes: translateNode(view.nodes, active.id, dx, dy), edges: view.edges })
      }
    },
    onEnd(point) {
      const active = interaction.take()
      if (active?.kind !== 'port' && active?.kind !== 'edge') return
      const view = read()
      const target = visibleRelease(point)
        ? flowHit(worldPoint(point, view.viewport), view)
        : undefined
      if (active.kind === 'edge') {
        if (target?.kind === 'edge' && target.edge.id === active.edge.id) selectEdge(target.edge)
        return
      }
      view.preview(null)
      if (target?.kind !== 'node' && target?.kind !== 'port') return
      const { sourceId, sourceHandle } = active
      if (!view.nodes.some((node) => node.id === sourceId)) return
      const destination = target.node.id
      const prefix = `e-${sourceId}-${destination}-`
      let stamp = Math.max(Date.now(), lastStamp + 1)
      const usedIds = new Set(view.edges.map((edge) => edge.id))
      while (usedIds.has(`${prefix}${stamp}`)) stamp++
      const edge: FlowEdge = {
        id: `${prefix}${stamp}`,
        source: sourceId,
        sourceHandle,
        target: destination,
        targetHandle: undefined,
      }
      const edges = addEdge(view.edges, edge)
      if (edges === view.edges) return
      lastStamp = stamp
      view.commit({ nodes: view.nodes, edges })
    },
    onCancel() {
      if (interaction.take()?.kind === 'port') read().preview(null)
    },
    onZoom(sample) {
      const view = read()
      if (!view.disableZoom) view.updateViewport(zoomFlowViewport(view.viewport, sample))
    },
    selectNode,
    selectEdge,
    deleteSelection() {
      const view = read()
      if (view.selection.nodeIds.length === 0 && view.selection.edgeIds.length === 0) return
      const removedNodes = new Set(view.selection.nodeIds)
      const removedEdges = new Set(view.selection.edgeIds)
      view.commit({
        nodes: view.nodes.filter((node) => !removedNodes.has(node.id)),
        edges: view.edges.filter(
          (edge) =>
            !removedEdges.has(edge.id) &&
            !removedNodes.has(edge.source) &&
            !removedNodes.has(edge.target),
        ),
      })
      view.select({ nodeIds: [], edgeIds: [] })
    },
  }
}
