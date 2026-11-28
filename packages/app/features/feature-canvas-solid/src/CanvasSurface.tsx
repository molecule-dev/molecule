import { type Component, onCleanup } from 'solid-js'

import { canvasZoomSample, createCanvasSurfaceDrag, zoomViewport } from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import { useCanvasViewport } from './hooks.js'
import type { CanvasSurfaceProps } from './types.js'

/**
 * Pan/zoom container — the shared base every canvas variant builds on.
 *
 * Wheel scroll zooms around the cursor; primary-button drag on the
 * empty surface pans; children render inside a CSS-transformed inner
 * layer so they live in canvas-coordinate-space (use
 * `screenToCanvas` / `canvasToScreen` to translate as needed).
 *
 * Children that handle their own pointer gestures (e.g.
 * `<CanvasNode>`) should call `e.stopPropagation()` on pointerdown to
 * suppress surface pan.
 *
 * This is the Solid counterpart of `@molecule/app-feature-canvas-react`'s
 * `<CanvasSurface>`: the same props (React names) and the same DOM for the
 * same input.
 *
 * @param props - Component props (see {@link CanvasSurfaceProps}).
 * @returns The rendered canvas surface.
 */
export const CanvasSurface: Component<CanvasSurfaceProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  // Not destructured: Solid getters must be read inside the JSX effect.
  const canvas = useCanvasViewport(() => ({
    initial: props.initialViewport,
    limits: props.limits,
    value: props.viewport,
    onChange: props.onViewportChange,
  }))

  let root: HTMLDivElement | undefined
  const drag = createCanvasSurfaceDrag(() => ({
    contentDrag: props.contentDrag,
    panOnDrag: props.panOnDrag,
    onBackgroundContact: props.onBackgroundContact,
    panBy: canvas.panBy,
  }))
  const gesture = createWebDrag({
    drag,
    zoom: {
      wheel: 'all',
      onZoom(sample) {
        const { factor, from, at } = canvasZoomSample(sample, props.zoomFactor ?? 1.1)
        const current = canvas.viewport
        const next = zoomViewport(current, factor, from, at, props.limits)
        if (next !== current) canvas.setViewport(next)
      },
    },
  })
  onCleanup(() => gesture.attach(null))

  /** Offers background and tool gestures without claiming an ordinary child press. */
  function pointerDown(event: PointerEvent): void {
    if (!root) return
    const background = event.target === root
    if (background) props.onBackgroundPointerDown?.(event)
    if (background || props.contentDrag) gesture.start(root, event)
  }

  const resolvedAriaLabel = (): string =>
    props.ariaLabel ?? t('canvas.aria.surface', {}, { defaultValue: 'Canvas surface' })

  return (
    <div
      ref={(element) => {
        root = element
        gesture.attach(element)
      }}
      role="application"
      aria-label={resolvedAriaLabel()}
      data-mol-id="canvas-surface"
      class={cm.cn(cm.position('relative'), cm.surfaceSecondary, props.className)}
      style={{
        position: 'relative',
        overflow: 'hidden',
        'touch-action': 'none',
        width: `${props.width}px`,
        height: `${props.height}px`,
      }}
      onPointerDown={pointerDown}
    >
      <div
        data-mol-id="canvas-surface-inner"
        data-canvas-zoom={canvas.viewport.zoom}
        data-canvas-x={canvas.viewport.x}
        data-canvas-y={canvas.viewport.y}
        style={{
          position: 'absolute',
          top: '0px',
          left: '0px',
          'transform-origin': '0 0',
          transform: `scale(${canvas.viewport.zoom}) translate(${-canvas.viewport.x}px, ${-canvas.viewport.y}px)`,
          width: '0px',
          height: '0px',
        }}
      >
        {props.children}
      </div>
    </div>
  )
}
