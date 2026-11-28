/**
 * Vue pan/zoom container: the shared base every canvas variant builds on.
 *
 * @module
 */

import { defineComponent, h, onUnmounted, type VNode, type VNodeChild } from 'vue'

import { canvasZoomSample, createCanvasSurfaceDrag, zoomViewport } from '@molecule/app-canvas-logic'
import { createWebDrag } from '@molecule/app-pointer-events-dom'
import { getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import { useCanvasViewport } from './hooks.js'
import type { CanvasSurfaceProps } from './types.js'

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
 * This is the Vue counterpart of `@molecule/app-feature-canvas-react`'s
 * `<CanvasSurface>`: the same props (React names) and the same DOM for the
 * same input. Children arrive as the default slot or a `children` prop.
 *
 * @param props - Component props (React names).
 * @returns The canvas surface component.
 */
export const CanvasSurface = defineComponent(
  (props: CanvasSurfaceProps, { slots }) => {
    const cm = getClassMap()
    const { t } = useTranslation()

    const { viewport, panBy, setViewport } = useCanvasViewport(() => ({
      initial: props.initialViewport,
      limits: props.limits,
      value: props.viewport,
      onChange: props.onViewportChange,
    }))

    let root: HTMLDivElement | null = null
    const drag = createCanvasSurfaceDrag(() => ({
      contentDrag: props.contentDrag,
      panOnDrag: props.panOnDrag,
      onBackgroundContact: props.onBackgroundContact,
      panBy,
    }))
    const gesture = createWebDrag({
      drag,
      zoom: {
        wheel: 'all',
        onZoom(sample) {
          const { factor, from, at } = canvasZoomSample(sample, props.zoomFactor ?? 1.1)
          const current = viewport.value
          const next = zoomViewport(current, factor, from, at, props.limits)
          if (next !== current) setViewport(next)
        },
      },
    })
    onUnmounted(() => gesture.attach(null))

    /** Offers background presses and content-tool presses to the same gesture owner. */
    function pointerDown(event: PointerEvent): void {
      if (!root) return
      const background = event.target === root
      if (background) props.onBackgroundPointerDown?.(event)
      if (background || props.contentDrag) gesture.start(root, event)
    }

    return (): VNode => {
      const vp = viewport.value
      const resolvedAriaLabel =
        props.ariaLabel ?? t('canvas.aria.surface', {}, { defaultValue: 'Canvas surface' })
      return h(
        'div',
        {
          ref: (element: unknown) => {
            root = element instanceof HTMLDivElement ? element : null
            gesture.attach(root)
          },
          role: 'application',
          'aria-label': resolvedAriaLabel,
          'data-mol-id': 'canvas-surface',
          class: cm.cn(cm.position('relative'), cm.surfaceSecondary, props.className),
          style: {
            position: 'relative',
            overflow: 'hidden',
            touchAction: 'none',
            width: `${props.width}px`,
            height: `${props.height}px`,
          },
          onPointerdown: pointerDown,
        },
        [
          h(
            'div',
            {
              'data-mol-id': 'canvas-surface-inner',
              'data-canvas-zoom': vp.zoom,
              'data-canvas-x': vp.x,
              'data-canvas-y': vp.y,
              style: {
                position: 'absolute',
                top: '0px',
                left: '0px',
                transformOrigin: '0 0',
                transform: `scale(${vp.zoom}) translate(${-vp.x}px, ${-vp.y}px)`,
                width: '0px',
                height: '0px',
              },
            },
            slotOrProp(slots.default, props.children),
          ),
        ],
      )
    }
  },
  {
    name: 'CanvasSurface',
    props: [
      'viewport',
      'initialViewport',
      'onViewportChange',
      'limits',
      'zoomFactor',
      'panOnDrag',
      'onBackgroundPointerDown',
      'onBackgroundContact',
      'contentDrag',
      'width',
      'height',
      'ariaLabel',
      'children',
      'className',
    ],
  },
)
