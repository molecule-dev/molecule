/**
 * FlowCanvas component (React parity): the Angular counterpart of
 * `@molecule/app-flow-canvas-react`'s `<FlowCanvas>` — the same props (React
 * names), the same ClassMap classes, the same inline geometry and the same DOM
 * for the same input.
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  ChangeDetectorRef,
  Component,
  ElementRef,
  inject,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  type Renderer2,
  RendererFactory2,
  signal,
  type TemplateRef,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  MolSlotCopy,
  setElementPresent,
  type SlotReader,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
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
import { type ElementDragProps, getClassMap, type UIClassMap } from '@molecule/app-ui'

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

/** One edge's rendered geometry. */
interface RenderableEdge {
  /** The edge. */
  edge: FlowEdge
  /** The SVG path between its default ports. */
  d: string
  /** Whether the edge is in the current selection. */
  selected: boolean
}

/** The `ngTemplateOutlet` context a node renderer receives. */
type NodeTemplateContext = {
  /** The node (React's first renderer argument). */
  $implicit: FlowNode
  /** The node, Angular's `let-a0` binding. */
  a0: FlowNode
  /** React's second renderer argument (unused by this renderer). */
  a1?: unknown
  /** React's third renderer argument (unused by this renderer). */
  a2?: unknown
}

/** Counter that makes each mounted canvas's generated ids unique. */
let canvasInstances = 0

/**
 * FlowCanvas component.
 *
 * The host IS the outer `<div>` (`div[mol-flow-canvas]`), matching React's
 * root exactly. Renders nodes as absolutely-positioned `<div>` slots and edges
 * as a single `<svg>` overlay containing one `<path>` per edge.
 *
 * Node renderers are templates (`nodeRenderers[type]`, context `$implicit` =
 * the node); children passed as projected content render inside every node
 * that has no matching renderer — React renders one copy per node, so each
 * fallback node renders its own `MolSlotCopy` of them (a `*molLazy` child is
 * a live instance in each node).
 */
@Component({
  selector: 'div[mol-flow-canvas]',
  standalone: true,
  imports: [MolSlotCopy, NgTemplateOutlet],
  inputs: [
    'nodes',
    'edges',
    'onChange',
    'nodeRenderers',
    'onSelectionChange',
    'onEdgeClick',
    'onNodeClick',
    'disableDeleteShortcut',
    'disablePan',
    'disableZoom',
    'showGrid',
    'initialViewport',
    'className',
  ],
  hostDirectives: [MolPlacement],
  host: {
    role: 'application',
    '[attr.aria-label]': 'canvasLabel()',
    'data-mol-id': 'flow-canvas',
    '[class]': 'classes()',
    '[style.overflow]': '"hidden"',
    '[style.touch-action]': '"none"',
    '[style.width]': '"100%"',
    '[style.height]': '"100%"',
  },
  // prettier-ignore
  template: `@if (showGridValue()) {<div aria-hidden="true" data-mol-id="flow-canvas-grid" [style.position]="'absolute'" [style.inset]="'0px'" [style.background-image]="'radial-gradient(circle, rgba(127,127,127,0.35) 1px, transparent 1px)'" [style.background-size]="gridSize()" [style.background-position]="gridPosition()" [style.pointer-events]="'none'"></div>}<div data-mol-id="flow-canvas-world" [style.transform]="worldTransform()" [style.transform-origin]="'0 0'" [style.position]="'absolute'" [style.inset]="'0px'"><svg aria-hidden="true" data-mol-id="flow-canvas-edges" width="100%" height="100%" [style.position]="'absolute'" [style.inset]="'0px'" [style.overflow]="'visible'" [style.pointer-events]="'none'">@for (item of renderableEdges(); track item.edge.id) {<g><path [attr.d]="item.d" [attr.data-mol-id]="'flow-canvas-edge-hit-' + item.edge.id" fill="none" stroke="transparent" [attr.stroke-width]="edgeHitWidth" [style.pointer-events]="'stroke'" [style.cursor]="'pointer'" (click)="edgeClick($event, item.edge)"></path><path [attr.d]="item.d" [attr.data-mol-id]="'flow-canvas-edge-' + item.edge.id" [attr.data-selected]="item.selected ? 'true' : 'false'" fill="none" stroke="currentColor" [attr.stroke-width]="item.selected ? 2.5 : 1.5" [attr.opacity]="item.selected ? 1 : 0.6" [style.pointer-events]="'none'"></path></g>}@if (pendingPath(); as pendingD) {<path [attr.d]="pendingD" data-mol-id="flow-canvas-pending-edge" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="4 4" opacity="0.7" [style.pointer-events]="'none'"></path>}</svg>@for (node of nodeList(); track node.id; let i = $index) {<div role="group" [attr.data-mol-id]="'flow-canvas-node-' + node.id" [attr.data-selected]="isNodeSelected(node) ? 'true' : 'false'" [attr.data-node-type]="node.type" [class]="nodeClasses(node)" [style.position]="'absolute'" [style.transform]="nodeTransform(node)" [style.width.px]="nodeWidth(node)" [style.height.px]="nodeHeight(node)"><button type="button" [attr.data-mol-id]="'flow-canvas-node-select-' + node.id" [attr.aria-label]="selectButtonName(node, i)" [attr.aria-labelledby]="selectButtonLabel(node, i)" (click)="selectClick($event, node)" [class]="selectClasses()" [style.background]="'transparent'" [style.border]="'none'" [style.padding]="'0px'"></button><div [attr.id]="contentId(i)" [class]="relativeClass()" [style.width]="'100%'" [style.height]="'100%'">@if (rendererFor(node); as nodeTpl) {<ng-container [ngTemplateOutlet]="nodeTpl" [ngTemplateOutletContext]="rendererContext(node)" />} @else {<ng-container [molSlotCopy]="fallbackChildren()" />}</div><div role="button" [attr.aria-label]="handleLabel()" [attr.data-mol-id]="'flow-canvas-node-handle-' + node.id" [style.position]="'absolute'" [style.right]="'-6px'" [style.top]="'50%'" [style.width]="'12px'" [style.height]="'12px'" [style.margin-top]="'-6px'" [style.border-radius]="'50%'" [style.background]="'currentColor'" [style.cursor]="'crosshair'"></div></div>}<div #childSlot [style.display]="'none'"><ng-content></ng-content></div></div>`,
})
export class FlowCanvas implements OnInit, OnChanges, OnDestroy {
  /** Nodes (controlled) or initial nodes (uncontrolled). */
  nodes?: FlowNode[]
  /** Edges (controlled) or initial edges (uncontrolled). */
  edges?: FlowEdge[]
  /** If provided, the canvas runs in controlled mode. */
  onChange?: (next: FlowChange) => void
  /** Map of node `type` → renderer template. */
  nodeRenderers?: FlowNodeRenderers
  /** Fired when the selection changes. */
  onSelectionChange?: (selection: FlowSelection) => void
  /** Fired when an edge is clicked. */
  onEdgeClick?: (edge: FlowEdge) => void
  /** Fired when a node is clicked. */
  onNodeClick?: (node: FlowNode) => void
  /** Disables the built-in delete-key shortcut. */
  disableDeleteShortcut?: boolean
  /** Disables panning of the canvas. */
  disablePan?: boolean
  /** Disables zooming via mouse wheel. */
  disableZoom?: boolean
  /** Show the dotted background grid (defaults to true at read time). */
  showGrid?: boolean
  /** Initial viewport (uncontrolled only). */
  initialViewport?: FlowViewport
  /** Extra classes merged onto the outer wrapper. */
  className?: string

  /** Internal nodes used in uncontrolled mode (React's `useState`). */
  private internalNodes: FlowNode[] = []
  /** Internal edges used in uncontrolled mode. */
  private internalEdges: FlowEdge[] = []
  /** Current selection. */
  private selection: FlowSelection = { nodeIds: [], edgeIds: [] }
  /** Current pan + zoom. */
  private viewport: FlowViewport = DEFAULT_FLOW_VIEWPORT
  /** The connection being drawn, if any. */
  private pendingConnection: FlowConnection | null = null
  /** Shared width of the invisible hit stroke. */
  readonly edgeHitWidth = FLOW_EDGE_HIT_WIDTH

  private gesture?: WebDragBinding

  /** The projected children, rendered in every node that has no renderer. */
  readonly fallbackChildren = signal<readonly Node[]>([])

  /** This canvas's generated-id base (React's `useId`). */
  private readonly idBase = `mol-flow-${++canvasInstances}`

  /** The `<ng-content>` capture point for fallback children. */
  @ViewChild('childSlot') private childSlot?: ElementRef<HTMLElement>

  /** The host element — React's root `<div>`. */
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)
  /** Marks the view dirty after a window-level (non-template) event. */
  private readonly cdr = inject(ChangeDetectorRef)
  /** The DOM renderer, for the select buttons' attributes. */
  private readonly renderer: Renderer2 = inject(RendererFactory2).createRenderer(null, null)
  /** The window keydown listener, so it can be removed on destroy. */
  private readonly onKeyDown = (event: KeyboardEvent): void => this.handleKeyDown(event)
  private view: Window | null = null

  private readonly interaction = createFlowInteraction(() => ({
    nodes: this.nodeList(),
    edges: this.edgeList(),
    selection: this.selection,
    viewport: this.viewport,
    disablePan: this.disablePan,
    disableZoom: this.disableZoom,
    commit: (next) => {
      this.commit(next)
      this.cdr.markForCheck()
    },
    select: (next) => {
      this.setSelectionAndNotify(next)
      this.cdr.markForCheck()
    },
    onNodeClick: this.onNodeClick,
    onEdgeClick: this.onEdgeClick,
    updateViewport: (next) => {
      this.viewport = next
      this.cdr.markForCheck()
    },
    preview: (next) => {
      this.pendingConnection = next
      this.cdr.markForCheck()
    },
  }))

  /** Returns the current portable drag and focal zoom handlers. */
  private gestureOptions(): ElementDragProps {
    return {
      drag: this.interaction,
      zoom: this.disableZoom ? undefined : { wheel: 'all', onZoom: this.interaction.onZoom },
    }
  }

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch.
   */
  private readonly i18n = useTranslation()

  constructor() {
    usePlacement((hasContent) => this.place(hasContent))
  }

  /** Snapshots the initial (uncontrolled) state, as React's `useState` does. */
  ngOnInit(): void {
    this.internalNodes = this.nodes ?? []
    this.internalEdges = this.edges ?? []
    this.viewport = this.initialViewport ?? DEFAULT_FLOW_VIEWPORT
    const host = this.host.nativeElement
    this.gesture = bindWebDrag(host, this.gestureOptions())
    this.view = host.ownerDocument.defaultView
    this.view?.addEventListener('keydown', this.onKeyDown)
  }

  /** Updates the gesture when its wheel and pinch settings change. */
  ngOnChanges(): void {
    this.gesture?.update(this.gestureOptions())
  }

  /** Releases the element gesture and global shortcut. */
  ngOnDestroy(): void {
    this.gesture?.destroy()
    this.view?.removeEventListener('keydown', this.onKeyDown)
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /** Whether `onChange` makes the canvas controlled. */
  isControlled(): boolean {
    return typeof this.onChange === 'function'
  }

  /** The nodes the canvas renders. */
  nodeList(): FlowNode[] {
    return this.isControlled() ? (this.nodes ?? []) : this.internalNodes
  }

  /** The edges the canvas renders. */
  edgeList(): FlowEdge[] {
    return this.isControlled() ? (this.edges ?? []) : this.internalEdges
  }

  /** Whether the grid is shown (React's `showGrid = true` default). */
  showGridValue(): boolean {
    return this.showGrid ?? true
  }

  /**
   * The canvas' accessible name (React's `flowCanvas.aria.canvas`).
   * @returns The translated label.
   */
  canvasLabel(): string {
    return this.i18n.t('flowCanvas.aria.canvas', {}, { defaultValue: 'Flow canvas' })
  }

  /**
   * A source handle's accessible name (React's `flowCanvas.aria.sourceHandle`).
   * @returns The translated label.
   */
  handleLabel(): string {
    return this.i18n.t('flowCanvas.aria.sourceHandle', {}, { defaultValue: 'Drag to connect' })
  }

  /**
   * The wrapper class list (React's `cm.cn(cm.position('relative'), cm.surfaceSecondary, className)`).
   * @returns The class string.
   */
  classes(): string {
    const cm = this.cm()
    return cm.cn(cm.position('relative'), cm.surfaceSecondary, this.className)
  }

  /**
   * A node's class list.
   * @param node - The node.
   * @returns The class string.
   */
  nodeClasses(node: FlowNode): string {
    const cm = this.cm()
    return cm.cn(
      cm.surface,
      cm.borderAll,
      this.isNodeSelected(node) ? cm.borderBPrimary : '',
      cm.cursorPointer,
    )
  }

  /**
   * The select button's class list.
   * @returns The class string.
   */
  selectClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)
  }

  /**
   * The content wrapper's class list.
   * @returns The class string.
   */
  relativeClass(): string {
    return this.cm().position('relative')
  }

  /**
   * The world layer's inline style (React's viewport transform).
   * @returns The transform string.
   */
  worldTransform(): string {
    return `translate(${this.viewport.x}px, ${this.viewport.y}px) scale(${this.viewport.zoom})`
  }

  /**
   * The grid's background size.
   * @returns The background-size string.
   */
  gridSize(): string {
    return `${24 * this.viewport.zoom}px ${24 * this.viewport.zoom}px`
  }

  /**
   * The grid's background position.
   * @returns The background-position string.
   */
  gridPosition(): string {
    return `${this.viewport.x}px ${this.viewport.y}px`
  }

  /**
   * A node's transform.
   * @param node - The node.
   * @returns The transform string.
   */
  nodeTransform(node: FlowNode): string {
    return `translate(${node.position.x}px, ${node.position.y}px)`
  }

  /**
   * A node's width (React's `node.width ?? 180`).
   * @param node - The node.
   * @returns The width in world units.
   */
  nodeWidth(node: FlowNode): number {
    return node.width ?? DEFAULT_NODE_WIDTH
  }

  /**
   * A node's height (React's `node.height ?? 80`).
   * @param node - The node.
   * @returns The height in world units.
   */
  nodeHeight(node: FlowNode): number {
    return node.height ?? DEFAULT_NODE_HEIGHT
  }

  /**
   * Whether a node is in the selection.
   * @param node - The node.
   * @returns True when selected.
   */
  isNodeSelected(node: FlowNode): boolean {
    return this.selection.nodeIds.includes(node.id)
  }

  /**
   * A node content element's generated id (index-based: ids may hold spaces).
   * @param index - The node index.
   * @returns The id.
   */
  contentId(index: number): string {
    return `${this.idBase}-node-${index}`
  }

  /**
   * The select button's accessible name: the node's own `ariaLabel` when it
   * has one, else the translated numbered label when neither a renderer nor
   * projected children fill the node (a nameless button is unoperable for a
   * screen reader), else null — the button is named by its content element.
   *
   * @param node - The node.
   * @param index - The node index.
   * @returns The name, or null when the content names the button.
   */
  selectButtonName(node: FlowNode, index: number): string | null {
    if (node.ariaLabel) return node.ariaLabel
    if (!this.rendererFor(node) && this.fallbackChildren().length === 0) {
      return this.i18n.t(
        'flowCanvas.aria.node',
        { number: index + 1 },
        { defaultValue: 'Node {{number}}' },
      )
    }
    return null
  }

  /**
   * The content element that names the select button, when the button is
   * named by its content rather than an aria-label (see
   * {@link selectButtonName}).
   *
   * @param node - The node.
   * @param index - The node index.
   * @returns The content id, or null.
   */
  selectButtonLabel(node: FlowNode, index: number): string | null {
    if (node.ariaLabel) return null
    if (!this.rendererFor(node) && this.fallbackChildren().length === 0) return null
    return this.contentId(index)
  }

  /**
   * The renderer template for a node's type, when one is registered.
   * @param node - The node.
   * @returns The template, or null.
   */
  rendererFor(node: FlowNode): TemplateRef<NodeTemplateContext> | null {
    return this.nodeRenderers?.[node.type] ?? null
  }

  /**
   * The context a node renderer receives (React passes the node as its first argument).
   * @param node - The node.
   * @returns The template context.
   */
  rendererContext(node: FlowNode): NodeTemplateContext {
    return { $implicit: node, a0: node, a1: undefined, a2: undefined }
  }

  /**
   * The node with this id, when it exists.
   * @param id - The node id.
   * @returns The node, or undefined.
   */
  findNode(id: string): FlowNode | undefined {
    return this.nodeList().find((node) => node.id === id)
  }

  /**
   * The edges whose endpoints both exist, with their rendered geometry.
   * @returns The renderable edges.
   */
  renderableEdges(): RenderableEdge[] {
    const out: RenderableEdge[] = []
    for (const edge of this.edgeList()) {
      const src = this.findNode(edge.source)
      const tgt = this.findNode(edge.target)
      if (!src || !tgt) continue
      out.push({
        edge,
        d: bezierPath(defaultSourcePort(src), defaultTargetPort(tgt)),
        selected: this.selection.edgeIds.includes(edge.id),
      })
    }
    return out
  }

  /**
   * The pending connection's SVG path, when its source node still exists.
   * @returns The path string, or null.
   */
  pendingPath(): string | null {
    const pending = this.pendingConnection
    if (!pending) return null
    const src = this.findNode(pending.sourceId)
    return src ? bezierPath(defaultSourcePort(src), pending.pointer) : null
  }

  /**
   * Commits a graph mutation.
   * @param next - New `{ nodes, edges }` after the mutation.
   */
  commit(next: FlowChange): void {
    if (this.isControlled()) this.onChange?.(next)
    else {
      this.internalNodes = next.nodes
      this.internalEdges = next.edges
    }
  }

  /**
   * Updates the selection and surfaces it through the optional callback.
   * @param next - New selection.
   */
  setSelectionAndNotify(next: FlowSelection): void {
    this.selection = next
    this.onSelectionChange?.(next)
  }

  /**
   * Selects a node from the keyboard-activated select button.
   * @param event - The click event.
   * @param node - The node.
   */
  selectClick(event: MouseEvent, node: FlowNode): void {
    if (event.detail === 0) this.interaction.selectNode(node)
  }

  /**
   * Selects an edge from non-pointer activation. Direct contact is resolved by geometry.
   * @param event - The click event.
   * @param edge - The clicked edge.
   */
  edgeClick(event: MouseEvent, edge: FlowEdge): void {
    event.stopPropagation()
    this.interaction.selectEdge(edge)
  }

  /**
   * The window-level Backspace / Delete shortcut handler.
   * @param event - Native keyboard event.
   */
  handleKeyDown(event: KeyboardEvent): void {
    if (this.disableDeleteShortcut || (event.key !== 'Backspace' && event.key !== 'Delete')) return
    const target = event.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    )
      return
    this.interaction.deleteSelection()
  }

  /**
   * Reads the projected children and hides the always-mounted capture point;
   * every no-renderer node renders a copy of them. Runs from the placement
   * function: right after Angular changes a node of the capture, when a signal
   * it read changes, and after every render. "Did the caller project
   * children" also decides each select button's accessible name (see
   * {@link selectButtonName}).
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private place(hasContent: SlotReader): void {
    const capture = this.childSlot?.nativeElement
    if (capture) {
      // `hasContent.nodes` registers the read, so a consumer @if that adds or
      // removes a child re-runs this function in the same renderer call.
      this.fallbackChildren.set(hasContent.nodes(capture))
      setElementPresent(capture, false)
    }
    for (const path of this.host.nativeElement.querySelectorAll(
      '[data-mol-id^="flow-canvas-edge-hit-"]',
    )) {
      markPressTarget(path)
    }
    this.syncSelectButtonNames()
  }

  /**
   * Writes each select button's accessible name to match its node (see
   * {@link selectButtonName}). The template bindings re-evaluate only in a
   * change-detection pass, and the projected children land in the capture after
   * the template first renders, so the buttons are synced here, right where the
   * children arrive. A later pass re-applies exactly these values, and the
   * values agree wherever they came from.
   */
  private syncSelectButtonNames(): void {
    const list = this.nodeList()
    for (let index = 0; index < list.length; index++) {
      const node = list[index]!
      const content = this.host.nativeElement.querySelector<HTMLElement>(
        `[id="${this.contentId(index)}"]`,
      )
      const button = content?.previousElementSibling
      if (!button) continue
      setDragPassthrough(button)
      const handle = content?.nextElementSibling
      if (handle) setDragPassthrough(handle)
      const name = this.selectButtonName(node, index)
      const labelledBy = this.selectButtonLabel(node, index)
      if (name !== null) {
        this.renderer.setAttribute(button, 'aria-label', name)
        this.renderer.removeAttribute(button, 'aria-labelledby')
      } else {
        this.renderer.removeAttribute(button, 'aria-label')
        if (labelledBy !== null) this.renderer.setAttribute(button, 'aria-labelledby', labelledBy)
        else this.renderer.removeAttribute(button, 'aria-labelledby')
      }
    }
  }
}
