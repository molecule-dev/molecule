import { type Component, createUniqueId, onCleanup, Show } from 'solid-js'

import { createCanvasNodeInteraction } from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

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
 * top via `children`.
 *
 * Accessibility: the base renders as `role="group"` named by `aria-label`.
 * `aria-selected` is not valid on a group, and the selectable roles
 * (`option`, `gridcell`, `treeitem`) need a listbox, grid or tree parent the
 * `role="application"` surface is not; `option` would also flatten the
 * resize handle button. A selected node is therefore described by a hidden
 * "Selected" text through `aria-describedby`.
 *
 * This is the Solid counterpart of `@molecule/app-feature-canvas-react`'s
 * `<CanvasNode>`: the same props (React names) and the same DOM for the same
 * input.
 *
 * @param props - Component props (see {@link CanvasNodeProps}).
 * @returns The rendered canvas node.
 */
export const CanvasNode: Component<CanvasNodeProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()

  let host: HTMLDivElement | undefined
  let grip: HTMLDivElement | undefined
  let selected = false
  const input = createCanvasNodeInteraction(() => ({
    position: props.position,
    size: props.size,
    zoom: readSurfaceZoom(host ?? null),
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
  onCleanup(() => {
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

  const selectedDescriptionId = createUniqueId()

  const wrapperStyle = (): string => {
    let style = `position: absolute; left: ${props.position.x}px; top: ${props.position.y}px;`
    if (props.size) style += ` width: ${props.size.width}px; height: ${props.size.height}px;`
    return `${style} touch-action: none`
  }

  const handleStyle =
    'position: absolute; right: 0px; bottom: 0px; width: 12px; height: 12px; cursor: se-resize; touch-action: none'

  const resolvedAriaLabel = (): string =>
    props.ariaLabel ?? t('canvas.aria.node', {}, { defaultValue: 'Canvas node' })
  const resolvedHandleAriaLabel = (): string =>
    t('canvas.aria.resizeHandle', {}, { defaultValue: 'Resize node' })

  return (
    <div
      role="group"
      aria-label={resolvedAriaLabel()}
      aria-describedby={props.selected ? selectedDescriptionId : undefined}
      data-mol-id={props.id ? `canvas-node-${props.id}` : 'canvas-node'}
      data-canvas-node-id={props.id}
      data-selected={props.selected ? 'true' : undefined}
      class={cm.cn(cm.position('absolute'), props.className)}
      style={wrapperStyle()}
      ref={(element) => {
        host = element
      }}
      onPointerDown={(event) => {
        if (host) bodyInput.start(host, event)
      }}
      onPointerUp={onPointerUp}
    >
      {props.children}
      <Show when={props.selected}>
        <span id={selectedDescriptionId} hidden>
          {t('canvas.aria.nodeSelected', {}, { defaultValue: 'Selected' })}
        </span>
      </Show>
      <Show when={props.onResize && props.size}>
        <div
          role="button"
          aria-label={resolvedHandleAriaLabel()}
          data-mol-id={
            props.id ? `canvas-node-resize-handle-${props.id}` : 'canvas-node-resize-handle'
          }
          style={handleStyle}
          ref={(element) => {
            grip = element
            onCleanup(() => {
              gripInput.cancel()
              grip = undefined
            })
          }}
          onPointerDown={(event) => {
            if (grip) gripInput.start(grip, event)
          }}
        />
      </Show>
    </div>
  )
}
