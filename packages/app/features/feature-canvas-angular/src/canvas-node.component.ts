/**
 * CanvasNode component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, type OnDestroy } from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import { type CanvasContact, createCanvasNodeInteraction } from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'

import type { CanvasDragInfo, CanvasItemId, CanvasResizeInfo, Point, Size } from './types.js'

/** One mounted node's generated id counter (React's `useId()`). */
let nextDescriptionId = 0

/**
 * Read the canvas zoom from the nearest surface ancestor (defaults to 1).
 *
 * @param el - The element the gesture runs on.
 * @returns The surface zoom, or 1 when no ancestor carries one.
 */
function readSurfaceZoom(el: Element | null): number {
  let cur: Element | null = el
  while (cur) {
    const z = cur.getAttribute?.('data-canvas-zoom')
    if (z != null) {
      const parsed = parseFloat(z)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    cur = cur.parentElement
  }
  return 1
}

/**
 * CanvasNode component.
 *
 * Generic positioned + draggable + resizable wrapper. The host IS the node
 * (`div[mol-canvas-node]`), matching React's root exactly. It owns absolute
 * positioning at `position` (canvas units), an optional explicit `size`,
 * `onSelect` on a press that never moved, `onDrag` from any press on the node
 * body, and `onResize` from a SE-corner handle (rendered only when `onResize`
 * is supplied). It does NOT own visual chrome — wrappers compose chrome on top
 * with projected content.
 *
 * Accessibility: the host renders as `role="group"` named by `aria-label`.
 * `aria-selected` is not valid on a group, and the selectable roles need a
 * listbox, grid or tree parent the `role="application"` surface is not; a
 * selected node is therefore described by a hidden "Selected" text through
 * `aria-describedby`.
 */
@Component({
  selector: 'div[mol-canvas-node]',
  standalone: true,
  inputs: [
    'id',
    'position',
    'size',
    'selected',
    'onSelect',
    'onSelectContact',
    'onDrag',
    'onResize',
    'ariaLabel',
    'className',
  ],
  host: {
    '[attr.role]': "'group'",
    '[attr.aria-label]': 'resolvedAriaLabel()',
    '[attr.aria-describedby]': 'selected ? descriptionId : null',
    '[attr.data-mol-id]': "id ? 'canvas-node-' + id : 'canvas-node'",
    '[attr.data-canvas-node-id]': 'id ?? null',
    '[attr.data-selected]': "selected ? 'true' : null",
    '[class]': 'classes()',
    '[style.position]': "'absolute'",
    '[style.left]': 'leftPx()',
    '[style.top]': 'topPx()',
    '[style.width]': 'widthPx()',
    '[style.height]': 'heightPx()',
    '[style.touch-action]': "'none'",
    '(pointerdown)': 'onPointerDown($event)',
    '(pointerup)': 'onPointerUp($event)',
  },
  template: `<ng-content></ng-content>
    @if (selected) {
      <span [attr.id]="descriptionId" hidden>{{ selectedLabel() }}</span>
    }
    @if (onResize && size) {
      <div
        #grip
        role="button"
        [attr.aria-label]="handleLabel()"
        [attr.data-mol-id]="handleMolId()"
        [style.position]="'absolute'"
        [style.right]="'0px'"
        [style.bottom]="'0px'"
        [style.width]="'12px'"
        [style.height]="'12px'"
        [style.cursor]="'se-resize'"
        [style.touch-action]="'none'"
        (pointerdown)="onResizePointerDown($event, grip)"
      ></div>
    }`,
})
export class CanvasNode implements OnDestroy {
  /** Optional id, surfaced on `data-canvas-node-id` and via `onSelect`. */
  id?: CanvasItemId
  /** Canvas-space top-left position of the node. */
  position?: Point
  /** Optional canvas-space size. If omitted, the node sizes to content. */
  size?: Size
  /** Whether the node is currently selected. */
  selected?: boolean
  /** Called when a press that never moved activates the node. */
  onSelect?: (id: CanvasItemId | undefined, e: PointerEvent) => void
  /** Reports a stationary tap through the portable contact contract. */
  onSelectContact?: (id: CanvasItemId | undefined, contact: CanvasContact) => void
  /** Called continuously during a drag gesture. */
  onDrag?: (info: CanvasDragInfo) => void
  /** Called continuously during a resize gesture from the SE corner. */
  onResize?: (info: CanvasResizeInfo) => void
  /** Optional aria-label override (defaults to a translated label). */
  ariaLabel?: string
  /** Extra classes merged onto the wrapper. */
  className?: string

  /** Reactive translation. */
  private readonly i18n = useTranslation()
  /** This node's generated description id (React's `useId()`). */
  readonly descriptionId = `mol-canvas-node-${nextDescriptionId++}`

  private readonly host = inject<ElementRef<HTMLDivElement>>(ElementRef)
  private selectOnRelease = false
  private readonly input = createCanvasNodeInteraction(() => ({
    position: this.position ?? { x: 0, y: 0 },
    size: this.size,
    zoom: readSurfaceZoom(this.host.nativeElement),
    select: (point) => {
      this.selectOnRelease = true
      queueMicrotask(() => {
        this.selectOnRelease = false
      })
      this.onSelectContact?.(this.id, point)
    },
    move: this.onDrag,
    resize: this.onResize,
  }))
  private readonly body = createWebDrag(this.input.body)
  private readonly grip = createWebDrag(this.input.grip)

  /** Cancels any gesture whose host is being destroyed. */
  ngOnDestroy(): void {
    this.body.cancel()
    this.grip.cancel()
  }

  /**
   * The current class map.
   *
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the wrapper class list.
   *
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().position('absolute'), this.className)
  }

  /**
   * The node's left edge in canvas units.
   *
   * @returns The CSS length.
   */
  leftPx(): string {
    return `${this.position?.x ?? 0}px`
  }

  /**
   * The node's top edge in canvas units.
   *
   * @returns The CSS length.
   */
  topPx(): string {
    return `${this.position?.y ?? 0}px`
  }

  /**
   * The node's width, or `null` (no style) without a size.
   *
   * @returns The CSS length.
   */
  widthPx(): string | null {
    return this.size ? `${this.size.width}px` : null
  }

  /**
   * The node's height, or `null` (no style) without a size.
   *
   * @returns The CSS length.
   */
  heightPx(): string | null {
    return this.size ? `${this.size.height}px` : null
  }

  /**
   * The accessible name of the node.
   *
   * @returns The label.
   */
  resolvedAriaLabel(): string {
    return this.ariaLabel ?? this.i18n.t('canvas.aria.node', {}, { defaultValue: 'Canvas node' })
  }

  /**
   * The accessible name of the resize handle.
   *
   * @returns The label.
   */
  handleLabel(): string {
    return this.i18n.t('canvas.aria.resizeHandle', {}, { defaultValue: 'Resize node' })
  }

  /**
   * The hidden description a selected node is named by.
   *
   * @returns The text.
   */
  selectedLabel(): string {
    return this.i18n.t('canvas.aria.nodeSelected', {}, { defaultValue: 'Selected' })
  }

  /**
   * The resize handle's agent selector.
   *
   * @returns The `data-mol-id` value.
   */
  handleMolId(): string {
    return this.id ? `canvas-node-resize-handle-${this.id}` : 'canvas-node-resize-handle'
  }

  /**
   * Offers a node body press to the kit contact owner.
   *
   * @param event - The genuine browser pointer event.
   */
  onPointerDown(event: PointerEvent): void {
    this.body.start(this.host.nativeElement, event)
  }

  /**
   * Preserves the node's original browser pointer callback after an owned stationary release.
   *
   * @param event - The genuine browser pointer release.
   */
  onPointerUp(event: PointerEvent): void {
    if (!this.selectOnRelease) return
    this.selectOnRelease = false
    this.onSelect?.(this.id, event)
  }

  /**
   * Offers a grip press before the node body can start a drag.
   *
   * @param event - The genuine browser pointer event.
   * @param grip - The grip host.
   */
  onResizePointerDown(event: PointerEvent, grip: HTMLDivElement): void {
    this.grip.start(grip, event)
  }
}
