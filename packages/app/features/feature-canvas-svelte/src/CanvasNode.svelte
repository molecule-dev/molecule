<!--
  CanvasNode: the Svelte counterpart of `@molecule/app-feature-canvas-react`'s
  `<CanvasNode>` — generic positioned + draggable + resizable wrapper that
  renders into the canvas-coordinate-space layer of `<CanvasSurface>`. Same
  props (React names), same DOM.
-->
<script lang="ts">
  import { createCanvasNodeInteraction } from '@molecule/app-canvas-logic'
  import { createWebDrag } from '@molecule/app-pointer-events-dom'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { CanvasNodeProps } from './types.js'

  let {
    id,
    position,
    size,
    selected = false,
    onSelect,
    onSelectContact,
    onDrag,
    onResize,
    ariaLabel,
    className,
    children,
  }: CanvasNodeProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  /**
   * Reads the canvas zoom from the nearest surface ancestor (defaults to 1).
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

  let host = $state<HTMLDivElement>()
  let grip = $state<HTMLDivElement>()
  let selectedOnRelease = false
  const input = createCanvasNodeInteraction(() => ({
    position,
    size,
    zoom: readSurfaceZoom(host ?? null),
    select(point) {
      selectedOnRelease = true
      queueMicrotask(() => {
        selectedOnRelease = false
      })
      onSelectContact?.(id, point)
    },
    move: onDrag,
    resize: onResize,
  }))
  const bodyInput = createWebDrag(input.body)
  const gripInput = createWebDrag(input.grip)

  $effect(() => () => bodyInput.cancel())
  $effect(() => {
    if (grip) return () => gripInput.cancel()
  })

  /** Reports selection with the genuine pointer-up event after the active drag confirms a tap. */
  function onPointerUp(event: PointerEvent): void {
    if (!selectedOnRelease) return
    selectedOnRelease = false
    onSelect?.(id, event)
  }

  const selectedDescriptionId = $props.id()

  const wrapperStyle = $derived(
    `position: absolute; left: ${position.x}px; top: ${position.y}px;${size ? ` width: ${size.width}px; height: ${size.height}px;` : ''} touch-action: none`,
  )
  const handleStyle =
    'position: absolute; right: 0px; bottom: 0px; width: 12px; height: 12px; cursor: se-resize; touch-action: none'

  const resolvedAriaLabel = $derived(
    ariaLabel ?? t('canvas.aria.node', {}, { defaultValue: 'Canvas node' }),
  )
  const resolvedHandleAriaLabel = $derived(
    t('canvas.aria.resizeHandle', {}, { defaultValue: 'Resize node' }),
  )
</script>

<div
  role="group"
  aria-label={resolvedAriaLabel}
  aria-describedby={selected ? selectedDescriptionId : undefined}
  data-mol-id={id ? `canvas-node-${id}` : 'canvas-node'}
  data-canvas-node-id={id}
  data-selected={selected ? 'true' : undefined}
  class={cm.cn(cm.position('absolute'), className)}
  style={wrapperStyle}
  bind:this={host}
  onpointerdown={(event) => {
    if (host) bodyInput.start(host, event)
  }}
  onpointerup={onPointerUp}
>
  {#if children}{@render children?.()}{/if}
  {#if selected}
    <span id={selectedDescriptionId} hidden>
      {t('canvas.aria.nodeSelected', {}, { defaultValue: 'Selected' })}
    </span>
  {/if}
  {#if onResize && size}
    <!-- React's handle is a div with role="button" and no tabindex; keep the DOM identical. -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      role="button"
      aria-label={resolvedHandleAriaLabel}
      data-mol-id={id ? `canvas-node-resize-handle-${id}` : 'canvas-node-resize-handle'}
      style={handleStyle}
      bind:this={grip}
      onpointerdown={(event) => {
        if (grip) gripInput.start(grip, event)
      }}
    ></div>
  {/if}
</div>
