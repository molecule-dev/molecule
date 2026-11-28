/**
 * Vue positioned + draggable + resizable canvas node.
 *
 * @module
 */

import { defineComponent, h, onUnmounted, useId, type VNode, type VNodeChild } from 'vue'

import { createCanvasNodeInteraction } from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import type { CanvasNodeProps } from './types.js'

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
 * Resolves the children that may arrive as the default slot or as a `children`
 * prop: the slot wins, and an absent pair contributes nothing.
 *
 * @param slot - The default slot render function, when the caller passed one.
 * @param prop - The `children` prop, when the caller passed it.
 * @returns The children to render.
 */
const slotOrProp = (
  slot: (() => VNodeChild[]) | undefined,
  prop: VNodeChild | null | undefined,
): VNodeChild[] => {
  if (slot) return slot()
  return prop != null ? [prop] : []
}

/**
 * Generic positioned + draggable + resizable wrapper. Renders into the
 * canvas-coordinate-space layer of `<CanvasSurface>`.
 *
 * The base is intentionally minimal — it owns:
 *   - absolute positioning at `position` (canvas units).
 *   - optional explicit `size` (canvas units).
 *   - `onSelect` on pointerdown (with `e.stopPropagation()` so the
 *     surface doesn't pan).
 *   - `onDrag` from any pointerdown on the node body.
 *   - `onResize` from a SE-corner handle (only rendered if `onResize`
 *     is supplied).
 *
 * It does NOT own visual chrome — wrapper packages compose chrome on
 * top via the default slot.
 *
 * Accessibility: the base renders as `role="group"` named by `aria-label`.
 * `aria-selected` is not valid on a group, and the selectable roles
 * (`option`, `gridcell`, `treeitem`) need a listbox, grid or tree parent the
 * `role="application"` surface is not; `option` would also flatten the
 * resize handle button. A selected node is therefore described by a hidden
 * "Selected" text through `aria-describedby`.
 *
 * This is the Vue counterpart of `@molecule/app-feature-canvas-react`'s
 * `<CanvasNode>`: the same props (React names) and the same DOM for the same
 * input.
 *
 * @param props - Component props (React names).
 * @returns The node component.
 */
export const CanvasNode = defineComponent(
  (props: CanvasNodeProps, { slots }) => {
    const cm = getClassMap()
    const { t } = useTranslation()

    let host: HTMLDivElement | null = null
    let grip: HTMLDivElement | null = null
    let selected = false
    const input = createCanvasNodeInteraction(() => ({
      position: props.position,
      size: props.size,
      zoom: readSurfaceZoom(host),
      select(point) {
        selected = true
        queueMicrotask(() => {
          selected = false
        })
        props.onSelectContact?.(props.id, point)
      },
      move: props.onDrag,
      resize: props.onResize,
    }))
    const bodyInput = createWebDrag(input.body)
    const gripInput = createWebDrag(input.grip)
    onUnmounted(() => {
      bodyInput.cancel()
      gripInput.cancel()
    })

    /**
     * Delivers the browser release only when the kit completed a stationary tap.
     *
     * @param event - Original browser event for the release.
     */
    function onPointerUp(event: PointerEvent): void {
      if (!selected) return
      selected = false
      props.onSelect?.(props.id, event)
    }

    const selectedDescriptionId = useId()

    return (): VNode => {
      const resolvedAriaLabel =
        props.ariaLabel ?? t('canvas.aria.node', {}, { defaultValue: 'Canvas node' })
      const resolvedHandleAriaLabel = t(
        'canvas.aria.resizeHandle',
        {},
        {
          defaultValue: 'Resize node',
        },
      )

      const wrapperStyle: Record<string, string> = {
        position: 'absolute',
        left: `${props.position.x}px`,
        top: `${props.position.y}px`,
      }
      if (props.size) {
        wrapperStyle.width = `${props.size.width}px`
        wrapperStyle.height = `${props.size.height}px`
      }
      wrapperStyle.touchAction = 'none'

      const children: VNodeChild[] = slotOrProp(slots.default, props.children)
      if (props.selected)
        children.push(
          h(
            'span',
            { id: selectedDescriptionId, hidden: true },
            t('canvas.aria.nodeSelected', {}, { defaultValue: 'Selected' }),
          ),
        )
      if (props.onResize && props.size)
        children.push(
          h('div', {
            role: 'button',
            'aria-label': resolvedHandleAriaLabel,
            'data-mol-id': props.id
              ? `canvas-node-resize-handle-${props.id}`
              : 'canvas-node-resize-handle',
            style: {
              position: 'absolute',
              right: '0px',
              bottom: '0px',
              width: '12px',
              height: '12px',
              cursor: 'se-resize',
              touchAction: 'none',
            },
            ref: (element: unknown) => {
              if (element instanceof HTMLDivElement) grip = element
              else {
                gripInput.cancel()
                grip = null
              }
            },
            onPointerdown: (event: PointerEvent) => {
              if (grip) gripInput.start(grip, event)
            },
          }),
        )

      return h(
        'div',
        {
          role: 'group',
          'aria-label': resolvedAriaLabel,
          'aria-describedby': props.selected ? selectedDescriptionId : undefined,
          'data-mol-id': props.id ? `canvas-node-${props.id}` : 'canvas-node',
          'data-canvas-node-id': props.id,
          'data-selected': props.selected ? 'true' : undefined,
          class: cm.cn(cm.position('absolute'), props.className),
          style: wrapperStyle,
          ref: (element: unknown) => {
            host = element instanceof HTMLDivElement ? element : null
          },
          onPointerdown: (event: PointerEvent) => {
            if (host) bodyInput.start(host, event)
          },
          onPointerup: onPointerUp,
        },
        children,
      )
    }
  },
  {
    name: 'CanvasNode',
    props: [
      'id',
      'position',
      'size',
      'selected',
      'onSelect',
      'onSelectContact',
      'onDrag',
      'onResize',
      'ariaLabel',
      'children',
      'className',
    ],
  },
)
