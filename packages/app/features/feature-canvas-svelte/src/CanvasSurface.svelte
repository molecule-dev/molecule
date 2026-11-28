<!--
  CanvasSurface: the Svelte counterpart of `@molecule/app-feature-canvas-react`'s
  `<CanvasSurface>` — pan/zoom container whose children render in
  canvas-coordinate-space. Wheel scroll zooms around the cursor; primary-button
  drag on the empty surface pans. Same props (React names), same DOM.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import {
    canvasZoomSample,
    clampViewport,
    createCanvasSurfaceDrag,
    panViewport,
    zoomViewport,
  } from '@molecule/app-canvas-logic'
  import { createWebDrag } from '@molecule/app-pointer-events-dom'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { CanvasSurfaceProps, CanvasViewport } from './types.js'

  let {
    viewport,
    initialViewport,
    onViewportChange,
    limits,
    zoomFactor = 1.1,
    panOnDrag = true,
    onBackgroundPointerDown,
    onBackgroundContact,
    contentDrag,
    width,
    height,
    ariaLabel,
    className,
    children,
  }: CanvasSurfaceProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  // React's `useState` seed: the initial viewport is read once, so a later
  // `initialViewport` prop never resets an uncontrolled viewport.
  let internal = $state<CanvasViewport>(untrack(() => initialViewport ?? { x: 0, y: 0, zoom: 1 }))
  const current = $derived(viewport ?? internal)

  const resolvedAriaLabel = $derived(
    ariaLabel ?? t('canvas.aria.surface', {}, { defaultValue: 'Canvas surface' }),
  )

  const wrapperStyle = $derived(
    `position: relative; overflow: hidden; touch-action: none; width: ${width}px; height: ${height}px`,
  )
  // The inner layer is transformed so children render in canvas-space: the
  // canvas-space origin maps to (-viewport.x * zoom, -viewport.y * zoom).
  const innerStyle = $derived(
    `position: absolute; top: 0px; left: 0px; transform-origin: 0 0; transform: scale(${current.zoom}) translate(${-current.x}px, ${-current.y}px); width: 0px; height: 0px`,
  )

  let root = $state<HTMLDivElement>()
  const drag = createCanvasSurfaceDrag(() => ({
    contentDrag,
    panOnDrag,
    onBackgroundContact,
    panBy(dx, dy) {
      setViewport(panViewport(current, { x: dx, y: dy }))
    },
  }))
  const gesture = createWebDrag({
    drag,
    zoom: {
      wheel: 'all',
      onZoom(sample) {
        const { factor, from, at } = canvasZoomSample(sample, zoomFactor)
        const next = zoomViewport(current, factor, from, at, limits)
        if (next !== current) setViewport(next)
      },
    },
  })

  $effect(() => {
    gesture.attach(root ?? null)
    return () => gesture.attach(null)
  })

  /** Clamps the requested viewport, notifies the caller and updates the uncontrolled camera. */
  function setViewport(next: CanvasViewport): void {
    const clamped = clampViewport(next, limits)
    onViewportChange?.(clamped)
    if (viewport === undefined) internal = clamped
  }

  /** Offers the gesture to the canvas owner when it starts on the background or a content tool. */
  function pointerDown(event: PointerEvent): void {
    if (!root) return
    const background = event.target === root
    if (background) onBackgroundPointerDown?.(event)
    if (background || contentDrag) gesture.start(root, event)
  }
</script>

<div
  bind:this={root}
  role="application"
  aria-label={resolvedAriaLabel}
  data-mol-id="canvas-surface"
  class={cm.cn(cm.position('relative'), cm.surfaceSecondary, className)}
  style={wrapperStyle}
  onpointerdown={pointerDown}
>
  <div
    data-mol-id="canvas-surface-inner"
    data-canvas-zoom={current.zoom}
    data-canvas-x={current.x}
    data-canvas-y={current.y}
    style={innerStyle}
  >
    {#if children}{@render children?.()}{/if}
  </div>
</div>
