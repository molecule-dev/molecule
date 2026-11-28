/**
 * Vue flow / DAG editor: the Vue counterpart of
 * `@molecule/app-flow-canvas-react`'s `<FlowCanvas>` — the same props (React
 * names), the same ClassMap classes, the same inline geometry and the same DOM
 * for the same input.
 *
 * @module
 */

import {
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  type PropType,
  ref,
  useId,
  type VNode,
  type VNodeChild,
  watch,
} from 'vue'

import {
  createFlowInteraction,
  DEFAULT_FLOW_VIEWPORT,
  FLOW_EDGE_HIT_WIDTH,
  type FlowConnection,
} from '@molecule/app-canvas-logic/flow'
import {
  bindWebDrag,
  markPressTarget,
  setDragPassthrough,
  type WebDragBinding,
} from '@molecule/app-pointer-events-dom'
import { type ElementDragProps, getClassMap } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import {
  bezierPath,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  defaultSourcePort,
  defaultTargetPort,
} from './geometry.js'
import type {
  FlowChange,
  FlowEdge,
  FlowNode,
  FlowNodeRenderers,
  FlowSelection,
  FlowViewport,
} from './types.js'

/**
 * Visual flow / DAG editor.
 *
 * Renders nodes as absolutely-positioned `<div>` slots and edges as a single
 * `<svg>` overlay containing one `<path>` per edge. Built-in interactions:
 *
 * - **Drag a node** — press on a node body and drag to reposition.
 * - **Pan the canvas** — press on empty space and drag.
 * - **Zoom** — mouse-wheel scroll (anchored on the cursor).
 * - **Connect ports** — press on a source handle (right edge of a node) and
 *   drag onto another node to create an edge.
 * - **Select** — click a node or edge, or Tab to a node's select button and
 *   press Enter / Space; Backspace / Delete removes everything in the
 *   selection.
 *
 * Style is driven entirely by `getClassMap()`. Inline styles are reserved for
 * geometry — node `transform: translate(...)`, viewport pan/zoom, SVG
 * attributes — which classes can't express.
 *
 * @returns The flow-canvas component.
 */
export const FlowCanvas = defineComponent({
  name: 'FlowCanvas',
  props: {
    nodes: { type: Array as PropType<FlowNode[]>, required: true },
    edges: { type: Array as PropType<FlowEdge[]>, required: true },
    onChange: Function as PropType<(next: FlowChange) => void>,
    nodeRenderers: Object as PropType<FlowNodeRenderers>,
    onSelectionChange: Function as PropType<(selection: FlowSelection) => void>,
    onEdgeClick: Function as PropType<(edge: FlowEdge) => void>,
    onNodeClick: Function as PropType<(node: FlowNode) => void>,
    disableDeleteShortcut: { type: Boolean, default: false },
    disablePan: { type: Boolean, default: false },
    disableZoom: { type: Boolean, default: false },
    showGrid: { type: Boolean, default: true },
    initialViewport: Object as PropType<FlowViewport>,
    className: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()

    // Internal mirrors used in uncontrolled mode (React's `useState`). Refs so
    // an interaction re-renders the canvas, as React's state setters do.
    const internalNodes = ref<FlowNode[]>(props.nodes)
    const internalEdges = ref<FlowEdge[]>(props.edges)

    const selection = ref<FlowSelection>({ nodeIds: [], edgeIds: [] })
    const viewport = ref<FlowViewport>(props.initialViewport ?? DEFAULT_FLOW_VIEWPORT)
    const pendingConnection = ref<FlowConnection | null>(null)
    let rootEl: HTMLElement | null = null

    const idBase = useId()

    /** Whether `onChange` makes the canvas controlled. */
    const controlled = (): boolean => typeof props.onChange === 'function'
    /** The nodes the canvas renders. */
    const nodes = (): FlowNode[] => (controlled() ? props.nodes : internalNodes.value)
    /** The edges the canvas renders. */
    const edges = (): FlowEdge[] => (controlled() ? props.edges : internalEdges.value)

    /**
     * Commit a graph mutation.
     *
     * @param next - New `{ nodes, edges }` after the mutation.
     */
    const commit = (next: FlowChange): void => {
      if (controlled()) props.onChange?.(next)
      else {
        internalNodes.value = next.nodes
        internalEdges.value = next.edges
      }
    }

    /**
     * Update selection state and surface the change via the optional callback.
     *
     * @param next - New selection.
     */
    const setSelectionAndNotify = (next: FlowSelection): void => {
      selection.value = next
      props.onSelectionChange?.(next)
    }

    const interaction = createFlowInteraction(() => ({
      nodes: nodes(),
      edges: edges(),
      selection: selection.value,
      viewport: viewport.value,
      disablePan: props.disablePan,
      disableZoom: props.disableZoom,
      commit,
      select: setSelectionAndNotify,
      onNodeClick: props.onNodeClick,
      onEdgeClick: props.onEdgeClick,
      updateViewport: (next) => {
        viewport.value = next
      },
      preview: (next) => {
        pendingConnection.value = next
      },
    }))

    const gestureOptions = (): ElementDragProps => ({
      drag: interaction,
      zoom: props.disableZoom ? undefined : { wheel: 'all', onZoom: interaction.onZoom },
    })
    let gesture: WebDragBinding | undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (props.disableDeleteShortcut || (event.key !== 'Backspace' && event.key !== 'Delete'))
        return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      )
        return
      interaction.deleteSelection()
    }
    const bindEdge = (element: unknown): void => {
      if (element instanceof Element) markPressTarget(element)
    }
    const bindTarget = (element: unknown): void => {
      if (element instanceof Element) setDragPassthrough(element)
    }
    const setRoot = (element: unknown): void => {
      rootEl = element instanceof HTMLElement ? element : null
    }
    let view: Window | null = null
    onMounted(() => {
      if (!rootEl) return
      gesture = bindWebDrag(rootEl, gestureOptions())
      view = rootEl.ownerDocument.defaultView
      view?.addEventListener('keydown', onKeyDown)
    })
    watch(
      () => props.disableZoom,
      () => gesture?.update(gestureOptions()),
    )
    onBeforeUnmount(() => {
      gesture?.destroy()
      view?.removeEventListener('keydown', onKeyDown)
    })

    /** The node lookup the edge overlay uses. */
    const nodeById = (): Map<string, FlowNode> => {
      const map = new Map<string, FlowNode>()
      for (const node of nodes()) map.set(node.id, node)
      return map
    }

    /**
     * The content a node renders: its renderer's nodes, else the fallback slot.
     *
     * @param node - The node.
     * @returns The content children.
     */
    const nodeContent = (node: FlowNode): VNodeChild[] => {
      const renderer = props.nodeRenderers?.[node.type]
      if (renderer) return [renderer(node)]
      // Called per node: a VNode mounts once, so each node needs its own.
      return toChildArray(slots.default?.())
    }

    return (): VNode => {
      // React's `slot(childrenProp)`: an empty children list is absent.
      const hasFallback = toChildArray(slots.default?.()).length > 0
      const currentViewport = viewport.value
      const currentSelection = selection.value
      const currentPending = pendingConnection.value
      const byId = nodeById()

      const viewportTransform = {
        transform: `translate(${currentViewport.x}px, ${currentViewport.y}px) scale(${currentViewport.zoom})`,
        transformOrigin: '0 0',
        position: 'absolute',
        inset: '0px',
      } as const

      const edgeChildren: VNodeChild[] = []
      for (const edge of edges()) {
        const src = byId.get(edge.source)
        const tgt = byId.get(edge.target)
        if (!src || !tgt) continue
        const a = defaultSourcePort(src)
        const b = defaultTargetPort(tgt)
        const isSelected = currentSelection.edgeIds.includes(edge.id)
        edgeChildren.push(
          h('g', { key: edge.id }, [
            // Wide invisible hit-target so clicks land on thin lines.
            h('path', {
              d: bezierPath(a, b),
              'data-mol-id': `flow-canvas-edge-hit-${edge.id}`,
              ref: bindEdge,
              fill: 'none',
              stroke: 'transparent',
              'stroke-width': FLOW_EDGE_HIT_WIDTH,
              style: { pointerEvents: 'stroke', cursor: 'pointer' },
              onClick: (event: MouseEvent) => {
                event.stopPropagation()
                interaction.selectEdge(edge)
              },
            }),
            h('path', {
              d: bezierPath(a, b),
              'data-mol-id': `flow-canvas-edge-${edge.id}`,
              'data-selected': isSelected ? 'true' : 'false',
              fill: 'none',
              stroke: 'currentColor',
              'stroke-width': isSelected ? 2.5 : 1.5,
              opacity: isSelected ? 1 : 0.6,
              style: { pointerEvents: 'none' },
            }),
          ]),
        )
      }
      if (currentPending) {
        const src = byId.get(currentPending.sourceId)
        if (src) {
          edgeChildren.push(
            h('path', {
              d: bezierPath(defaultSourcePort(src), currentPending.pointer),
              'data-mol-id': 'flow-canvas-pending-edge',
              fill: 'none',
              stroke: 'currentColor',
              'stroke-width': 1.5,
              'stroke-dasharray': '4 4',
              opacity: 0.7,
              style: { pointerEvents: 'none' },
            }),
          )
        }
      }

      const worldChildren: VNodeChild[] = [
        h(
          'svg',
          {
            'aria-hidden': 'true',
            'data-mol-id': 'flow-canvas-edges',
            width: '100%',
            height: '100%',
            style: {
              position: 'absolute',
              inset: '0px',
              overflow: 'visible',
              pointerEvents: 'none',
            },
          },
          edgeChildren,
        ),
      ]

      nodes().forEach((node, index) => {
        const w = node.width ?? DEFAULT_NODE_WIDTH
        const hgt = node.height ?? DEFAULT_NODE_HEIGHT
        const isSelected = currentSelection.nodeIds.includes(node.id)
        // Index-based: a node id may hold spaces, which aria-labelledby would split.
        const contentId = `${idBase}-node-${index}`
        // The select button's name: the node's own `ariaLabel` when it has
        // one, else the translated numbered label when neither a renderer
        // nor the fallback slot fills the node (a nameless button is
        // unoperable for a screen reader), else the node's content as before.
        const buttonName =
          node.ariaLabel ??
          (!props.nodeRenderers?.[node.type] && !hasFallback
            ? t('flowCanvas.aria.node', { number: index + 1 }, { defaultValue: 'Node {{number}}' })
            : null)
        const buttonLabelledBy = buttonName == null ? contentId : null
        worldChildren.push(
          h(
            'div',
            {
              key: node.id,
              role: 'group',
              'data-mol-id': `flow-canvas-node-${node.id}`,
              'data-selected': isSelected ? 'true' : 'false',
              'data-node-type': node.type,
              class: cm.cn(
                cm.surface,
                cm.borderAll,
                isSelected ? cm.borderBPrimary : '',
                cm.cursorPointer,
              ),
              style: {
                position: 'absolute',
                transform: `translate(${node.position.x}px, ${node.position.y}px)`,
                width: `${w}px`,
                height: `${hgt}px`,
              },
            },
            [
              // The keyboard path to selection: a select button covering the node,
              // beneath its content and named by the node's `ariaLabel`, the content
              // it wraps, or the canvas's numbered node label. A sibling, not a
              // wrapper, so a renderer may hold its own inputs and buttons (nothing
              // interactive may nest in a button).
              h('button', {
                ref: bindTarget,
                type: 'button',
                'data-mol-id': `flow-canvas-node-select-${node.id}`,
                'aria-label': buttonName,
                'aria-labelledby': buttonLabelledBy,
                onClick: (event: MouseEvent) => {
                  // Only keyboard activation (Enter / Space on the focused
                  // button) — a browser synthesizes those clicks with `detail === 0`.
                  if (event.detail === 0) interaction.selectNode(node)
                },
                class: cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer),
                style: { background: 'transparent', border: 'none', padding: '0px' },
              }),
              h(
                'div',
                {
                  id: contentId,
                  class: cm.position('relative'),
                  style: { width: '100%', height: '100%' },
                },
                nodeContent(node),
              ),
              h('div', {
                role: 'button',
                'aria-label': t(
                  'flowCanvas.aria.sourceHandle',
                  {},
                  { defaultValue: 'Drag to connect' },
                ),
                'data-mol-id': `flow-canvas-node-handle-${node.id}`,
                ref: bindTarget,
                style: {
                  position: 'absolute',
                  right: '-6px',
                  top: '50%',
                  width: '12px',
                  height: '12px',
                  marginTop: '-6px',
                  borderRadius: '50%',
                  background: 'currentColor',
                  cursor: 'crosshair',
                },
              }),
            ],
          ),
        )
      })

      return h(
        'div',
        {
          ref: setRoot,
          role: 'application',
          'aria-label': t('flowCanvas.aria.canvas', {}, { defaultValue: 'Flow canvas' }),
          'data-mol-id': 'flow-canvas',
          class: cm.cn(cm.position('relative'), cm.surfaceSecondary, props.className),
          style: {
            overflow: 'hidden',
            touchAction: 'none',
            width: '100%',
            height: '100%',
          },
        },
        [
          props.showGrid
            ? h('div', {
                'aria-hidden': 'true',
                'data-mol-id': 'flow-canvas-grid',
                style: {
                  position: 'absolute',
                  inset: '0px',
                  backgroundImage:
                    'radial-gradient(circle, rgba(127,127,127,0.35) 1px, transparent 1px)',
                  backgroundSize: `${24 * currentViewport.zoom}px ${24 * currentViewport.zoom}px`,
                  backgroundPosition: `${currentViewport.x}px ${currentViewport.y}px`,
                  pointerEvents: 'none',
                },
              })
            : null,
          // World-transform layer holds nodes + the SVG edge overlay.
          h('div', { 'data-mol-id': 'flow-canvas-world', style: viewportTransform }, worldChildren),
        ],
      )
    }
  },
})
