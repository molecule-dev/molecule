/**
 * Solid flow / DAG editor: the Solid counterpart of
 * `@molecule/app-flow-canvas-react`'s `<FlowCanvas>` — the same props (React
 * names), the same ClassMap classes, the same inline geometry and the same DOM
 * for the same input.
 *
 * @module
 */

import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
} from 'solid-js'

import {
  createFlowInteraction,
  DEFAULT_FLOW_VIEWPORT,
  FLOW_EDGE_HIT_WIDTH,
  type FlowConnection,
} from '@molecule/app-canvas-logic/flow'
import { bindWebDrag, markPressTarget, setDragPassthrough } from '@molecule/app-pointer-events-dom'
import { ResolveNode, useTranslation } from '@molecule/app-solid'
import { type ElementDragProps, getClassMap } from '@molecule/app-ui'

import {
  bezierPath,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  defaultSourcePort,
  defaultTargetPort,
} from './geometry.js'
import type {
  FlowCanvasProps,
  FlowChange,
  FlowEdge,
  FlowNode,
  FlowSelection,
  FlowViewport,
} from './types.js'

// The two inline styles whose values the CSSOM normalizes: written straight
// into the template (a static JSX style object or string is compiled to a style
// attribute) they keep the raw text, while React's own inline styles are parsed
// ("currentColor" -> "currentcolor", "border: none" -> "border: medium").
// A function call keeps them on the runtime style path, which parses the string
// exactly as React's inline styles are parsed.
/** The select button's inline style — the native button chrome reset. */
const selectButtonStyle = (): string => 'background: transparent; border: none; padding: 0px'
/** A source handle's inline style. */
const handleStyle = (): string =>
  'position: absolute; right: -6px; top: 50%; width: 12px; height: 12px; ' +
  'margin-top: -6px; border-radius: 50%; background: currentColor; cursor: crosshair'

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
 * This is the Solid counterpart of `@molecule/app-flow-canvas-react`: the same
 * props (React names), the same ClassMap tokens, and the same DOM for the same
 * input.
 *
 * @param props - Component props (see {@link FlowCanvasProps}).
 * @returns The flow-canvas element.
 */
export const FlowCanvas: Component<FlowCanvasProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()

  // Internal mirrors used in uncontrolled mode (React's `useState`): the
  // initial props are read once, at mount.
  const [internalNodes, setInternalNodes] = createSignal<FlowNode[]>(props.nodes)
  const [internalEdges, setInternalEdges] = createSignal<FlowEdge[]>(props.edges)

  const [selection, setSelection] = createSignal<FlowSelection>({ nodeIds: [], edgeIds: [] })
  const [viewport, setViewport] = createSignal<FlowViewport>(
    props.initialViewport ?? DEFAULT_FLOW_VIEWPORT,
  )
  const [pendingConnection, setPendingConnection] = createSignal<FlowConnection | null>(null)
  const idBase = createUniqueId()
  let rootEl: HTMLDivElement | undefined

  /** Whether `onChange` makes the canvas controlled. */
  const controlled = (): boolean => typeof props.onChange === 'function'
  /** The nodes the canvas renders. */
  const nodes = (): FlowNode[] => (controlled() ? props.nodes : internalNodes())
  /** The edges the canvas renders. */
  const edges = (): FlowEdge[] => (controlled() ? props.edges : internalEdges())

  /**
   * Commit a graph mutation.
   *
   * @param next - New `{ nodes, edges }` after the mutation.
   */
  const commit = (next: FlowChange): void => {
    if (controlled()) props.onChange?.(next)
    else {
      setInternalNodes(next.nodes)
      setInternalEdges(next.edges)
    }
  }

  /**
   * Update selection state and surface the change via the optional callback.
   *
   * @param next - New selection.
   */
  const setSelectionAndNotify = (next: FlowSelection): void => {
    setSelection(next)
    props.onSelectionChange?.(next)
  }

  const interaction = createFlowInteraction(() => ({
    nodes: nodes(),
    edges: edges(),
    selection: selection(),
    viewport: viewport(),
    disablePan: props.disablePan,
    disableZoom: props.disableZoom,
    commit,
    select: setSelectionAndNotify,
    onNodeClick: props.onNodeClick,
    onEdgeClick: props.onEdgeClick,
    updateViewport: setViewport,
    preview: setPendingConnection,
  }))
  const gestureOptions = (): ElementDragProps => ({
    drag: interaction,
    zoom: props.disableZoom ? undefined : { wheel: 'all', onZoom: interaction.onZoom },
  })
  const onKeyDown = (event: KeyboardEvent): void => {
    if (props.disableDeleteShortcut || (event.key !== 'Backspace' && event.key !== 'Delete')) return
    const target = event.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    )
      return
    interaction.deleteSelection()
  }
  onMount(() => {
    if (!rootEl) return
    const view = rootEl.ownerDocument.defaultView
    const gesture = bindWebDrag(rootEl, gestureOptions())
    createEffect(() => gesture.update(gestureOptions()))
    view?.addEventListener('keydown', onKeyDown)
    onCleanup(() => {
      gesture.destroy()
      view?.removeEventListener('keydown', onKeyDown)
    })
  })

  // ---- Render ----

  /** The node lookup the edge overlay uses. */
  const nodeById = createMemo(() => {
    const map = new Map<string, FlowNode>()
    for (const node of nodes()) map.set(node.id, node)
    return map
  })

  /** The pending connection's path, or null while there is none. */
  const pendingPath = createMemo(() => {
    const pending = pendingConnection()
    if (!pending) return null
    const src = nodeById().get(pending.sourceId)
    return src ? bezierPath(defaultSourcePort(src), pending.pointer) : null
  })

  return (
    <div
      ref={(element) => {
        rootEl = element
      }}
      role="application"
      aria-label={t('flowCanvas.aria.canvas', {}, { defaultValue: 'Flow canvas' })}
      data-mol-id="flow-canvas"
      class={cm.cn(cm.position('relative'), cm.surfaceSecondary, props.className)}
      style={{
        overflow: 'hidden',
        'touch-action': 'none',
        width: '100%',
        height: '100%',
      }}
    >
      <Show when={props.showGrid !== false}>
        <div
          aria-hidden="true"
          data-mol-id="flow-canvas-grid"
          style={{
            position: 'absolute',
            inset: '0px',
            'background-image':
              'radial-gradient(circle, rgba(127,127,127,0.35) 1px, transparent 1px)',
            'background-size': `${24 * viewport().zoom}px ${24 * viewport().zoom}px`,
            'background-position': `${viewport().x}px ${viewport().y}px`,
            'pointer-events': 'none',
          }}
        />
      </Show>

      {/* World-transform layer holds nodes + the SVG edge overlay. */}
      <div
        data-mol-id="flow-canvas-world"
        style={{
          transform: `translate(${viewport().x}px, ${viewport().y}px) scale(${viewport().zoom})`,
          'transform-origin': '0 0',
          position: 'absolute',
          inset: '0px',
        }}
      >
        <svg
          aria-hidden="true"
          data-mol-id="flow-canvas-edges"
          width="100%"
          height="100%"
          style={{
            position: 'absolute',
            inset: '0px',
            overflow: 'visible',
            'pointer-events': 'none',
          }}
        >
          <For each={edges()}>
            {(edge) => {
              const ports = createMemo(() => {
                const src = nodeById().get(edge.source)
                const tgt = nodeById().get(edge.target)
                return src && tgt ? { a: defaultSourcePort(src), b: defaultTargetPort(tgt) } : null
              })
              return (
                <Show when={ports()}>
                  {(p) => (
                    <g>
                      {/* Wide invisible hit-target so clicks land on thin lines. */}
                      <path
                        d={bezierPath(p().a, p().b)}
                        data-mol-id={`flow-canvas-edge-hit-${edge.id}`}
                        ref={(element) => markPressTarget(element)}
                        fill="none"
                        stroke="transparent"
                        stroke-width={FLOW_EDGE_HIT_WIDTH}
                        style={{ 'pointer-events': 'stroke', cursor: 'pointer' }}
                        onClick={(event) => {
                          event.stopPropagation()
                          interaction.selectEdge(edge)
                        }}
                      />
                      <path
                        d={bezierPath(p().a, p().b)}
                        data-mol-id={`flow-canvas-edge-${edge.id}`}
                        data-selected={selection().edgeIds.includes(edge.id) ? 'true' : 'false'}
                        fill="none"
                        stroke="currentColor"
                        stroke-width={selection().edgeIds.includes(edge.id) ? 2.5 : 1.5}
                        opacity={selection().edgeIds.includes(edge.id) ? 1 : 0.6}
                        style={{ 'pointer-events': 'none' }}
                      />
                    </g>
                  )}
                </Show>
              )
            }}
          </For>
          <Show when={pendingPath()}>
            {(d) => (
              <path
                d={d()}
                data-mol-id="flow-canvas-pending-edge"
                fill="none"
                stroke="currentColor"
                stroke-width={1.5}
                stroke-dasharray="4 4"
                opacity={0.7}
                style={{ 'pointer-events': 'none' }}
              />
            )}
          </Show>
        </svg>

        <For each={nodes()}>
          {(node, index) => {
            const w = (): number => node.width ?? DEFAULT_NODE_WIDTH
            const h = (): number => node.height ?? DEFAULT_NODE_HEIGHT
            const isSelected = (): boolean => selection().nodeIds.includes(node.id)
            // Index-based: a node id may hold spaces, which aria-labelledby would split.
            const contentId = `${idBase}-node-${index()}`
            // The select button's name: the node's own `ariaLabel` when it has
            // one, else the translated numbered label when neither a renderer
            // nor children fills the node (a nameless button is unoperable for
            // a screen reader), else the node's content as before.
            const buttonName = (hasChildren: boolean): string | undefined =>
              node.ariaLabel ??
              (!props.nodeRenderers?.[node.type] && !hasChildren
                ? t(
                    'flowCanvas.aria.node',
                    { number: index() + 1 },
                    { defaultValue: 'Node {{number}}' },
                  )
                : undefined)
            return (
              <div
                role="group"
                data-mol-id={`flow-canvas-node-${node.id}`}
                data-selected={isSelected() ? 'true' : 'false'}
                data-node-type={node.type}
                class={cm.cn(
                  cm.surface,
                  cm.borderAll,
                  isSelected() ? cm.borderBPrimary : '',
                  cm.cursorPointer,
                )}
                style={{
                  position: 'absolute',
                  transform: `translate(${node.position.x}px, ${node.position.y}px)`,
                  width: `${w()}px`,
                  height: `${h()}px`,
                }}
              >
                {/* The keyboard path to selection: a select button covering the node,
                    beneath its content and named by the node's `ariaLabel`, the content
                    it wraps, or the canvas's numbered node label. A sibling, not a
                    wrapper, so a renderer may hold its own inputs and buttons (nothing
                    interactive may nest in a button). */}
                {/* A renderer replaces the children, so the children are resolved
                    only for the node that shows them. */}
                <ResolveNode node={props.nodeRenderers?.[node.type] ? undefined : props.children}>
                  {(content, hasChildren) => {
                    const name = (): string | undefined => buttonName(hasChildren())
                    return (
                      <>
                        <button
                          ref={(element) => setDragPassthrough(element)}
                          type="button"
                          data-mol-id={`flow-canvas-node-select-${node.id}`}
                          aria-label={name()}
                          aria-labelledby={name() == null ? contentId : undefined}
                          onClick={(event) => {
                            // Only keyboard activation (Enter / Space on the focused
                            // button) — a browser synthesizes those clicks with `detail === 0`.
                            if (event.detail === 0) interaction.selectNode(node)
                          }}
                          class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
                          style={selectButtonStyle()}
                        />
                        <div
                          id={contentId}
                          class={cm.position('relative')}
                          style={{ width: '100%', height: '100%' }}
                        >
                          {props.nodeRenderers?.[node.type]
                            ? props.nodeRenderers[node.type]!(node)
                            : content()}
                        </div>
                      </>
                    )
                  }}
                </ResolveNode>
                <div
                  role="button"
                  aria-label={t(
                    'flowCanvas.aria.sourceHandle',
                    {},
                    { defaultValue: 'Drag to connect' },
                  )}
                  data-mol-id={`flow-canvas-node-handle-${node.id}`}
                  ref={(element) => setDragPassthrough(element)}
                  style={handleStyle()}
                />
              </div>
            )
          }}
        </For>
      </div>
    </div>
  )
}
