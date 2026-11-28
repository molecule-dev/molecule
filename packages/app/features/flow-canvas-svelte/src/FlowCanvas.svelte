<!--
  FlowCanvas: the Svelte counterpart of `@molecule/app-flow-canvas-react`'s
  `<FlowCanvas>` — a node-and-edge editor with drag, connect, pan, zoom,
  select and delete built in. Same props (React names), same ClassMap
  classes, same inline geometry, same DOM for the same input. Node renderers
  and the children fallback are snippets.
-->
<script lang="ts">
  import { untrack } from 'svelte'
  import type { Attachment } from 'svelte/attachments'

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
  } from '@molecule/app-pointer-events-dom'
  import { contentNodes, useTranslation } from '@molecule/app-svelte'
  import { type ElementDragProps, getClassMap } from '@molecule/app-ui'

  import {
    bezierPath,
    DEFAULT_NODE_HEIGHT,
    DEFAULT_NODE_WIDTH,
    defaultSourcePort,
    defaultTargetPort,
  } from './geometry.js'
  import type { FlowCanvasProps, FlowEdge, FlowNode, FlowSelection, FlowViewport } from './types.js'

  let {
    nodes: nodesProp,
    edges: edgesProp,
    onChange,
    nodeRenderers,
    children,
    onSelectionChange,
    onEdgeClick,
    onNodeClick,
    disableDeleteShortcut = false,
    disablePan = false,
    disableZoom = false,
    showGrid = true,
    initialViewport,
    className,
  }: FlowCanvasProps = $props()

  const cm = getClassMap()
  const { t } = useTranslation()

  // Internal mirrors used in uncontrolled mode (React's `useState`): the
  // initial props are snapshotted once.
  let internalNodes = $state<FlowNode[]>(untrack(() => nodesProp))
  let internalEdges = $state<FlowEdge[]>(untrack(() => edgesProp))

  let selection = $state<FlowSelection>({ nodeIds: [], edgeIds: [] })
  let viewport = $state<FlowViewport>(untrack(() => initialViewport ?? DEFAULT_FLOW_VIEWPORT))
  let pendingConnection = $state<FlowConnection | null>(null)

  /** The canvas root element, for rect maths and pointer capture. */

  // This instance's stable id (React's `useId()`).
  const idBase = $props.id()

  /** Whether `onChange` makes the canvas controlled. */
  const controlled = $derived(typeof onChange === 'function')
  /** The nodes the canvas renders. */
  const nodes = $derived(controlled ? nodesProp : internalNodes)
  /** The edges the canvas renders. */
  const edges = $derived(controlled ? edgesProp : internalEdges)

  /**
   * Commit a graph mutation.
   *
   * @param next - New `{ nodes, edges }` after the mutation.
   */
  const commit = (next: { nodes: FlowNode[]; edges: FlowEdge[] }): void => {
    if (controlled) onChange?.(next)
    else {
      internalNodes = next.nodes
      internalEdges = next.edges
    }
  }

  /**
   * Update selection state and surface the change via the optional callback.
   *
   * @param next - New selection.
   */
  const setSelectionAndNotify = (next: FlowSelection): void => {
    selection = next
    onSelectionChange?.(next)
  }

  const interaction = createFlowInteraction(() => ({
    nodes,
    edges,
    selection,
    viewport,
    disablePan,
    disableZoom,
    commit,
    select: setSelectionAndNotify,
    onNodeClick,
    onEdgeClick,
    updateViewport: (next) => {
      viewport = next
    },
    preview: (next) => {
      pendingConnection = next
    },
  }))

  const gestureOptions = (disabled: boolean): ElementDragProps => ({
    drag: interaction,
    zoom: disabled ? undefined : { wheel: 'all', onZoom: interaction.onZoom },
  })
  const onKeyDown = (event: KeyboardEvent): void => {
    if (disableDeleteShortcut || (event.key !== 'Backspace' && event.key !== 'Delete')) return
    const target = event.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    )
      return
    interaction.deleteSelection()
  }
  const bindGesture = (
    host: HTMLElement,
    disabled: boolean,
  ): { update(disabled: boolean): void; destroy(): void } => {
    const gesture = bindWebDrag(host, gestureOptions(disabled))
    const view = host.ownerDocument.defaultView
    view?.addEventListener('keydown', onKeyDown)
    return {
      update(next) {
        gesture.update(gestureOptions(next))
      },
      destroy() {
        gesture.destroy()
        view?.removeEventListener('keydown', onKeyDown)
      },
    }
  }
  const bindEdge: Attachment<Element> = (element) => markPressTarget(element)
  const bindTarget: Attachment<Element> = (element) => setDragPassthrough(element)

  // ---- Render helpers ----

  /**
   * The node with this id, when it exists.
   *
   * @param id - The node id.
   * @returns The node, or undefined.
   */
  const findNode = (id: string): FlowNode | undefined => nodes.find((node) => node.id === id)

  /** The content id of the node at this index (index-based: ids may hold spaces). */
  const contentId = (index: number): string => `${idBase}-node-${index}`

  // React's `slot(children) == null`: a children snippet that renders nothing (an empty list)
  // leaves the node content empty, so its select button falls back to the numbered aria-label. A
  // snippet's `{#each}` over no rows changes the DOM without changing the prop, so presence is
  // read per node's rendered content.
  let contentPresent = $state<Record<number, boolean>>({})
  const trackContent =
    (index: number): Attachment<HTMLElement> =>
    (element) => {
      const sync = (): void => {
        const present = contentNodes(element).some(
          (node) => node.nodeType === 1 || (node.textContent ?? '').trim() !== '',
        )
        if (contentPresent[index] !== present)
          contentPresent = { ...contentPresent, [index]: present }
      }
      sync()
      const observer = new MutationObserver(sync)
      observer.observe(element, { childList: true, characterData: true, subtree: true })
      return () => observer.disconnect()
    }
</script>

<div
  use:bindGesture={disableZoom}
  role="application"
  aria-label={t('flowCanvas.aria.canvas', {}, { defaultValue: 'Flow canvas' })}
  data-mol-id="flow-canvas"
  class={cm.cn(cm.position('relative'), cm.surfaceSecondary, className)}
  style:overflow="hidden"
  style:touch-action="none"
  style:width="100%"
  style:height="100%"
>
  {#if showGrid}
    <div
      aria-hidden="true"
      data-mol-id="flow-canvas-grid"
      style:position="absolute"
      style:inset="0px"
      style:background-image="radial-gradient(circle, rgba(127,127,127,0.35) 1px, transparent 1px)"
      style:background-size="{24 * viewport.zoom}px {24 * viewport.zoom}px"
      style:background-position="{viewport.x}px {viewport.y}px"
      style:pointer-events="none"
    ></div>
  {/if}

  <!-- World-transform layer holds nodes + the SVG edge overlay. -->
  <div
    data-mol-id="flow-canvas-world"
    style:transform="translate({viewport.x}px, {viewport.y}px) scale({viewport.zoom})"
    style:transform-origin="0 0"
    style:position="absolute"
    style:inset="0px"
  >
    <svg
      aria-hidden="true"
      data-mol-id="flow-canvas-edges"
      width="100%"
      height="100%"
      style:position="absolute"
      style:inset="0px"
      style:overflow="visible"
      style:pointer-events="none"
    >
      {#each edges as edge (edge.id)}
        {@const src = findNode(edge.source)}
        {@const tgt = findNode(edge.target)}
        {#if src && tgt}
          {@const a = defaultSourcePort(src)}
          {@const b = defaultTargetPort(tgt)}
          {@const isSelected = selection.edgeIds.includes(edge.id)}
          <g>
            <!-- Wide invisible hit-target so clicks land on thin lines.
                 It mirrors React's DOM exactly: no role, no tab stop, and the
                 node's select button is the keyboard path to a node. -->
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <path
              d={bezierPath(a, b)}
              data-mol-id="flow-canvas-edge-hit-{edge.id}"
              {@attach bindEdge}
              fill="none"
              stroke="transparent"
              stroke-width={FLOW_EDGE_HIT_WIDTH}
              style:pointer-events="stroke"
              style:cursor="pointer"
              onclick={(event) => {
                event.stopPropagation()
                interaction.selectEdge(edge)
              }}
            ></path>
            <path
              d={bezierPath(a, b)}
              data-mol-id="flow-canvas-edge-{edge.id}"
              data-selected={isSelected ? 'true' : 'false'}
              fill="none"
              stroke="currentColor"
              stroke-width={isSelected ? 2.5 : 1.5}
              opacity={isSelected ? 1 : 0.6}
              style:pointer-events="none"
            ></path>
          </g>
        {/if}
      {/each}
      {#if pendingConnection && findNode(pendingConnection.sourceId)}
        {@const pendingSource = findNode(pendingConnection.sourceId)!}
        <path
          d={bezierPath(defaultSourcePort(pendingSource), pendingConnection.pointer)}
          data-mol-id="flow-canvas-pending-edge"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-dasharray="4 4"
          opacity="0.7"
          style:pointer-events="none"
        ></path>
      {/if}
    </svg>

    {#each nodes as node, index (node.id)}
      {@const w = node.width ?? DEFAULT_NODE_WIDTH}
      {@const h = node.height ?? DEFAULT_NODE_HEIGHT}
      {@const isSelected = selection.nodeIds.includes(node.id)}
      <!-- The select button's name: the node's own `ariaLabel` when it has one,
           else the translated numbered label when neither a renderer nor
           children fills the node (a nameless button is unoperable for a screen
           reader), else the node's content as before. -->
      {@const buttonName =
        node.ariaLabel ??
        (!nodeRenderers?.[node.type] && !(children && contentPresent[index])
          ? t('flowCanvas.aria.node', { number: index + 1 }, { defaultValue: 'Node {{number}}' })
          : null)}
      <!-- The keyboard path to selection: a select button covering the node,
           beneath its content and named by the node's `ariaLabel`, the content
           it wraps, or the canvas's numbered node label. A sibling, not a
           wrapper, so a renderer may hold its own inputs and buttons. -->
      <div
        role="group"
        data-mol-id="flow-canvas-node-{node.id}"
        data-selected={isSelected ? 'true' : 'false'}
        data-node-type={node.type}
        class={cm.cn(
          cm.surface,
          cm.borderAll,
          isSelected ? cm.borderBPrimary : '',
          cm.cursorPointer,
        )}
        style:position="absolute"
        style:transform="translate({node.position.x}px, {node.position.y}px)"
        style:width="{w}px"
        style:height="{h}px"
      >
        <button
          {@attach bindTarget}
          type="button"
          data-mol-id="flow-canvas-node-select-{node.id}"
          aria-label={buttonName}
          aria-labelledby={buttonName == null ? contentId(index) : null}
          onclick={(event) => {
            // Only keyboard activation (Enter / Space on the focused button) —
            // a browser synthesizes those clicks with `detail === 0`.
            if (event.detail === 0) interaction.selectNode(node)
          }}
          class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
          style:background="transparent"
          style:border="none"
          style:padding="0px"
        ></button>
        <div
          id={contentId(index)}
          class={cm.position('relative')}
          style:width="100%"
          style:height="100%"
          {@attach trackContent(index)}
        >
          {#if nodeRenderers?.[node.type]}
            {@render nodeRenderers[node.type]?.(node)}
          {:else if children}
            {@render children?.()}
          {/if}
        </div>
        <!-- The connection handle is dragged, never focused: React's DOM gives it
             role="button" without a tab stop. -->
        <div
          role="button"
          aria-label={t('flowCanvas.aria.sourceHandle', {}, { defaultValue: 'Drag to connect' })}
          data-mol-id="flow-canvas-node-handle-{node.id}"
          {@attach bindTarget}
          style:position="absolute"
          style:right="-6px"
          style:top="50%"
          style:width="12px"
          style:height="12px"
          style:margin-top="-6px"
          style:border-radius="50%"
          style:background="currentColor"
          style:cursor="crosshair"
        ></div>
      </div>
    {/each}
  </div>
</div>
