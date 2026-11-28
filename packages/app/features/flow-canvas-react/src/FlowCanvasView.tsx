import { type ComponentType, type RefObject, useId, useMemo, useRef, useState } from 'react'

import { screenTranslationToViewport, type Size } from '@molecule/app-canvas-logic'
import {
  createFlowInteraction,
  DEFAULT_FLOW_VIEWPORT,
  FLOW_EDGE_HIT_WIDTH,
  FLOW_PORT_RADIUS,
  type FlowConnection,
  type FlowInteractionView,
} from '@molecule/app-canvas-logic/flow'
import { useTranslation } from '@molecule/app-react'
import { slot, useStableCallback } from '@molecule/app-react/render'
import { type ElementHandle, getClassMap } from '@molecule/app-ui'
import { Box, G, Path, Pressable, Svg } from '@molecule/app-ui-react/elements'

import type { FlowCanvasProps } from './flow-canvas.props.js'
import {
  bezierPath,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  defaultSourcePort,
  defaultTargetPort,
} from './geometry.js'
import type { FlowEdge, FlowNode, FlowSelection, FlowViewport } from './types.js'

interface FlowFrame {
  size?: Size
  onContactBounds?: (size: Size) => void
}

/** Small renderer differences in Flow's chrome and platform shortcut. */
export interface FlowCanvasPlatform {
  /** True on web, where non-pointer clicks have detail zero. */
  clickFallback: boolean
  /** Grid below the graph. */
  Grid: ComponentType<{ viewport: FlowViewport }>
  /** Device paint for the port, whose web ink is a CSS background. */
  PortPaint: ComponentType
  /** Touch and assistive delete affordance. */
  Delete: ComponentType<{ remove: () => void }>
  /** The native layout frame used to fit the drawing, when measured. */
  useFrame(ref: RefObject<ElementHandle | null>): FlowFrame
  /** Installs the browser-level delete shortcut, when supported. */
  useDeleteShortcut(
    ref: RefObject<ElementHandle | null>,
    remove: () => void,
    enabled: boolean,
  ): void
}

/**
 * Renders the Flow graph and routes input through the element gesture owner.
 *
 * @param props - The Flow props and platform chrome.
 * @returns The shared Flow canvas tree.
 */
export function FlowCanvasView({
  platform,
  ...props
}: FlowCanvasProps & { platform: FlowCanvasPlatform }): React.JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()

  const {
    nodes: nodesProp,
    edges: edgesProp,
    onChange,
    nodeRenderers,
    children: childrenProp,
    onSelectionChange,
    onEdgeClick,
    onNodeClick,
    disableDeleteShortcut = false,
    disablePan = false,
    disableZoom = false,
    showGrid = true,
    initialViewport,
    className,
  } = props

  const children = slot(childrenProp)
  const controlled = typeof onChange === 'function'

  // Internal mirror used in uncontrolled mode.
  const [internalNodes, setInternalNodes] = useState<FlowNode[]>(nodesProp)
  const [internalEdges, setInternalEdges] = useState<FlowEdge[]>(edgesProp)

  // In controlled mode the props ARE the state. In uncontrolled mode we
  // ignore later prop changes (mirroring React's `defaultValue` semantics).
  const nodes = controlled ? nodesProp : internalNodes
  const edges = controlled ? edgesProp : internalEdges

  const [selection, setSelection] = useState<FlowSelection>({ nodeIds: [], edgeIds: [] })
  const [viewport, setViewport] = useState<FlowViewport>(initialViewport ?? DEFAULT_FLOW_VIEWPORT)
  const rootRef = useRef<ElementHandle | null>(null)
  const [pendingConnection, setPendingConnection] = useState<FlowConnection | null>(null)

  // The kit can deliver several samples before React commits a render. Each
  // callback composes with the last sample's uncontrolled state and camera.
  const live = useRef({ nodes: internalNodes, edges: internalEdges, selection, viewport })
  const read = useStableCallback((): FlowInteractionView => ({
    nodes: controlled ? nodesProp : live.current.nodes,
    edges: controlled ? edgesProp : live.current.edges,
    selection: live.current.selection,
    viewport: live.current.viewport,
    disablePan,
    disableZoom,
    commit(next) {
      if (controlled) onChange(next)
      else {
        live.current.nodes = next.nodes
        live.current.edges = next.edges
        setInternalNodes(next.nodes)
        setInternalEdges(next.edges)
      }
    },
    select(next) {
      live.current.selection = next
      setSelection(next)
      onSelectionChange?.(next)
    },
    onNodeClick,
    onEdgeClick,
    updateViewport(next) {
      live.current.viewport = next
      setViewport(next)
    },
    preview: setPendingConnection,
  }))
  const [interaction] = useState(() => createFlowInteraction(read))
  platform.useDeleteShortcut(rootRef, interaction.deleteSelection, !disableDeleteShortcut)
  const frame = platform.useFrame(rootRef)
  const plane = frame.size ? screenTranslationToViewport(viewport) : undefined
  const width = frame.size && frame.size.width / (viewport.zoom || 1)
  const height = frame.size && frame.size.height / (viewport.zoom || 1)
  // Native paints at the frame's native resolution while the node overlay is scaled.
  const edgeViewport =
    width && height ? { x: 0, y: 0, width, height, scale: viewport.zoom || 1 } : undefined
  const edgeTransform = plane ? `translate(${-plane.x} ${-plane.y})` : undefined
  const Grid = platform.Grid
  const PortPaint = platform.PortPaint
  const Delete = platform.Delete

  // ---- Computed: lookup tables for rendering ----

  const nodeById = useMemo(() => {
    const m = new Map<string, FlowNode>()
    for (const n of nodes) m.set(n.id, n)
    return m
  }, [nodes])

  // ---- Render ----

  const ariaLabel = t('flowCanvas.aria.canvas', {}, { defaultValue: 'Flow canvas' })
  const idBase = useId()

  return (
    <Box
      as="div"
      ref={rootRef}
      accessibilityGroup={false}
      role="application"
      aria-label={ariaLabel}
      data-mol-id="flow-canvas"
      className={cm.cn(cm.position('relative'), cm.surfaceSecondary, className)}
      drag={{
        ...interaction,
        onStart(point) {
          frame.onContactBounds?.(point.bounds)
          interaction.onStart(point)
        },
      }}
      zoom={disableZoom ? undefined : { wheel: 'all', onZoom: interaction.onZoom }}
      style={{ overflow: 'hidden', width: '100%', height: '100%' }}
      webStyle={{ touchAction: 'none' }}
    >
      {showGrid && <Grid viewport={viewport} />}

      {/* The edges and node overlays share one top-left transform inside the untransformed frame. */}
      <Box
        as="div"
        data-mol-id="flow-canvas-world"
        style={{
          contentTransform: {
            translateX: plane ? 0 : viewport.x,
            translateY: plane ? 0 : viewport.y,
            scale: viewport.zoom,
          },
          position: 'absolute',
          top: 0,
          left: 0,
          width: width ?? '100%',
          height: height ?? '100%',
        }}
        webStyle={
          platform.clickFallback
            ? { top: undefined, left: undefined, width: undefined, height: undefined, inset: '0px' }
            : undefined
        }
      >
        <Svg
          aria-hidden
          data-mol-id="flow-canvas-edges"
          width={width ?? '100%'}
          height={height ?? '100%'}
          nativeViewport={edgeViewport}
          style={{ pointerEvents: 'none' }}
          webStyle={
            platform.clickFallback
              ? { position: 'absolute', inset: '0px', overflow: 'visible' }
              : { position: 'absolute', top: 0, left: 0 }
          }
        >
          {edges.map((edge) => {
            const src = nodeById.get(edge.source)
            const tgt = nodeById.get(edge.target)
            if (!src || !tgt) return null
            const a = defaultSourcePort(src)
            const b = defaultTargetPort(tgt)
            const isSelected = selection.edgeIds.includes(edge.id)
            return (
              <G key={edge.id} transform={edgeTransform}>
                {/* Wide invisible hit-target so clicks land on thin lines. */}
                <Path
                  d={bezierPath(a, b)}
                  data-mol-id={`flow-canvas-edge-hit-${edge.id}`}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={FLOW_EDGE_HIT_WIDTH}
                  style={{ pointerEvents: 'none' }}
                  webStyle={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                  onClick={
                    platform.clickFallback
                      ? (event) => {
                          event.stopPropagation()
                          interaction.selectEdge(edge)
                        }
                      : undefined
                  }
                />
                <Path
                  d={bezierPath(a, b)}
                  data-mol-id={`flow-canvas-edge-${edge.id}`}
                  data-selected={isSelected ? 'true' : 'false'}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={isSelected ? 2.5 : 1.5}
                  opacity={isSelected ? 1 : 0.6}
                  style={{ pointerEvents: 'none' }}
                />
              </G>
            )
          })}
          {pendingConnection &&
            (() => {
              const src = nodeById.get(pendingConnection.sourceId)
              if (!src) return null
              const a = defaultSourcePort(src)
              const b = pendingConnection.pointer
              return (
                <Path
                  d={bezierPath(a, b)}
                  transform={edgeTransform}
                  data-mol-id="flow-canvas-pending-edge"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                  opacity={0.7}
                  style={{ pointerEvents: 'none' }}
                />
              )
            })()}
        </Svg>

        {nodes.map((node, index) => {
          const w = node.width ?? DEFAULT_NODE_WIDTH
          const h = node.height ?? DEFAULT_NODE_HEIGHT
          const isSelected = selection.nodeIds.includes(node.id)
          const renderer = nodeRenderers?.[node.type]
          // Index-based: a node id may hold spaces, which aria-labelledby would split.
          const contentId = `${idBase}-node-${index}`
          // The select button's name: the node's own `ariaLabel` when it has
          // one, else the translated numbered label when neither a renderer
          // nor children fills the node (a nameless button is unoperable for a
          // screen reader), else the node's content as before.
          const buttonName =
            node.ariaLabel ??
            (!renderer && children == null
              ? t(
                  'flowCanvas.aria.node',
                  { number: index + 1 },
                  { defaultValue: 'Node {{number}}' },
                )
              : undefined)
          const buttonLabelledBy = buttonName == null ? contentId : undefined
          return (
            <Box
              as="div"
              key={node.id}
              role="group"
              data-mol-id={`flow-canvas-node-${node.id}`}
              data-selected={isSelected ? 'true' : 'false'}
              data-node-type={node.type}
              className={cm.cn(
                cm.surface,
                cm.borderAll,
                isSelected ? cm.borderBPrimary : '',
                cm.cursorPointer,
              )}
              style={{
                position: 'absolute',
                contentTransform: {
                  translateX: node.position.x - (plane?.x ?? 0),
                  translateY: node.position.y - (plane?.y ?? 0),
                  scale: 1,
                },
                width: w,
                height: h,
              }}
              webStyle={
                platform.clickFallback
                  ? {
                      transform: `translate(${node.position.x}px, ${node.position.y}px)`,
                      transformOrigin: undefined,
                    }
                  : undefined
              }
            >
              {/* The keyboard path to selection: a select button covering the node,
                  beneath its content and named by the node's `ariaLabel`, the content
                  it wraps, or the canvas's numbered node label. A sibling, not a
                  wrapper, so a renderer may hold its own inputs and buttons (nothing
                  interactive may nest in a button). */}
              <Pressable
                as="button"
                type="button"
                passDragToParent
                data-mol-id={`flow-canvas-node-select-${node.id}`}
                aria-label={buttonName}
                aria-labelledby={buttonLabelledBy}
                onClick={(event) => {
                  // Direct contact has already selected on drag start. A web
                  // keyboard click, or a native assistive activation, still selects.
                  if (!platform.clickFallback || event.detail === 0) interaction.selectNode(node)
                }}
                /* mol-bespoke-button: the node's keyboard hit area, not a CTA —
                   an empty, transparent button under the node's content. The
                   inline background/border/padding are native resets. */
                className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
                webStyle={{ background: 'transparent', border: 'none', padding: 0 }}
              />
              <Box
                as="div"
                id={contentId}
                className={cm.position('relative')}
                style={{ width: '100%', height: '100%' }}
              >
                {renderer ? renderer(node) : children}
              </Box>
              <Box
                as="div"
                role="button"
                passDragToParent
                aria-label={t(
                  'flowCanvas.aria.sourceHandle',
                  {},
                  { defaultValue: 'Drag to connect' },
                )}
                data-mol-id={`flow-canvas-node-handle-${node.id}`}
                /* mol-bespoke-button: a 12px connection HANDLE on a canvas
                   node — no label, no button surface, dragged rather than
                   clicked (cursor `crosshair`). Its `currentColor` fill is the
                   node's own ink, and a `cm.button()` tier would swallow the
                   handle at this size. */
                style={{
                  position: 'absolute',
                  right: -FLOW_PORT_RADIUS,
                  top: '50%',
                  width: FLOW_PORT_RADIUS * 2,
                  height: FLOW_PORT_RADIUS * 2,
                  marginTop: -FLOW_PORT_RADIUS,
                }}
                webStyle={{ borderRadius: '50%', background: 'currentColor', cursor: 'crosshair' }}
              >
                <PortPaint />
              </Box>
            </Box>
          )
        })}
      </Box>
      {!disableDeleteShortcut && (selection.nodeIds.length > 0 || selection.edgeIds.length > 0) && (
        <Delete remove={interaction.deleteSelection} />
      )}
    </Box>
  )
}
