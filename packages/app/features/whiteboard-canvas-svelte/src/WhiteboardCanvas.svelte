<!--
  WhiteboardCanvas: the Svelte counterpart of
  `@molecule/app-whiteboard-canvas-react`'s `WhiteboardCanvas` — pen / marker /
  eraser / sticky-note / line / arrow / shape / text tools layered on top of
  `@molecule/app-feature-canvas-svelte`'s `CanvasSurface`. Same props (React
  names), same ClassMap classes, same inline geometry, same DOM.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import {
    createWhiteboardInteraction,
    type WhiteboardDraft,
  } from '@molecule/app-canvas-logic/whiteboard'
  import { CanvasSurface, type CanvasViewport } from '@molecule/app-feature-canvas-svelte'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { buildShapePath, buildStrokePath, shapeBounds } from './strokes.js'
  import type { WhiteboardCanvasProps, WhiteboardStickyNote } from './types.js'

  let {
    strokes,
    shapes,
    stickyNotes,
    onChange,
    tool,
    strokeColor,
    strokeWidth,
    stickyBackground,
    width,
    height,
    initialViewport,
    viewportLimits,
    readOnly,
    ariaLabel,
    className,
    children,
  }: WhiteboardCanvasProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  // React's `useState` seed: the initial viewport is read once, so a later
  // `initialViewport` prop never resets the viewport.
  let viewport = $state<CanvasViewport>(untrack(() => initialViewport ?? { x: 0, y: 0, zoom: 1 }))

  let draft = $state.raw<WhiteboardDraft | null>(null)
  const draw = createWhiteboardInteraction(
    () => ({
      viewport,
      tool,
      readOnly,
      strokeColor,
      strokeWidth,
      stickyBackground,
      strokes,
      shapes,
      stickyNotes,
      onChange,
    }),
    (next) => {
      draft = next
    },
    () => t('whiteboard.stickyNote.placeholder', {}, { defaultValue: 'New note' }),
  )
  const drawing = $derived(tool !== 'select' && !readOnly)
  const renderStrokes = $derived(draft?.type === 'stroke' ? [...strokes, draft.value] : strokes)
  const renderShapes = $derived(draft?.type === 'shape' ? [...shapes, draft.value] : shapes)

  const resolvedAriaLabel = $derived(
    ariaLabel ?? t('whiteboard.aria.canvas', {}, { defaultValue: 'Whiteboard canvas' }),
  )

  const innerStyle = $derived(
    `position: absolute; inset: 0px; pointer-events: ${drawing ? 'auto' : 'none'}`,
  )

  const svgStyle =
    'position: absolute; top: 0px; left: 0px; overflow: visible; pointer-events: none'

  /**
   * The inline style of one sticky note.
   *
   * @param note - The sticky note to position.
   * @returns Its CSS text.
   */
  function stickyStyle(note: WhiteboardStickyNote): string {
    return `position: absolute; left: ${note.position.x}px; top: ${note.position.y}px; width: ${note.width}px; height: ${note.height}px; background: ${note.background}; color: ${note.color}; padding: 8px; box-sizing: border-box; white-space: pre-wrap; overflow: hidden; pointer-events: none`
  }
</script>

<CanvasSurface
  {viewport}
  contentDrag={drawing ? draw : undefined}
  onViewportChange={(next: CanvasViewport) => {
    viewport = next
  }}
  {width}
  {height}
  limits={viewportLimits}
  ariaLabel={resolvedAriaLabel}
  className={cm.cn(cm.surfaceSecondary, className)}
>
  <div data-mol-id="whiteboard-canvas-tool-layer" data-whiteboard-tool={tool} style={innerStyle}>
    <svg data-mol-id="whiteboard-canvas-svg" {width} {height} style={svgStyle}>
      {#each renderShapes as shape (shape.id)}
        {#if shape.kind === 'rect'}
          {@const b = shapeBounds(shape)}
          <rect
            data-mol-id="whiteboard-canvas-shape"
            data-shape-kind={shape.kind}
            x={b.x}
            y={b.y}
            width={b.width}
            height={b.height}
            stroke={shape.stroke}
            stroke-width={shape.strokeWidth}
            fill={shape.fill ?? 'none'}
          ></rect>
        {:else if shape.kind === 'ellipse'}
          {@const b = shapeBounds(shape)}
          <ellipse
            data-mol-id="whiteboard-canvas-shape"
            data-shape-kind={shape.kind}
            cx={b.x + b.width / 2}
            cy={b.y + b.height / 2}
            rx={b.width / 2}
            ry={b.height / 2}
            stroke={shape.stroke}
            stroke-width={shape.strokeWidth}
            fill={shape.fill ?? 'none'}
          ></ellipse>
        {:else}
          <path
            data-mol-id="whiteboard-canvas-shape"
            data-shape-kind={shape.kind}
            d={buildShapePath(shape)}
            stroke={shape.stroke}
            stroke-width={shape.strokeWidth}
            fill="none"
            stroke-linecap="round"
            stroke-linejoin="round"
          ></path>
        {/if}
      {/each}
      {#each renderStrokes as stroke (stroke.id)}
        <path
          data-mol-id="whiteboard-canvas-stroke"
          data-stroke-kind={stroke.kind}
          d={buildStrokePath(stroke.points)}
          stroke={stroke.color}
          stroke-width={stroke.width}
          fill="none"
          stroke-linecap="round"
          stroke-linejoin="round"
          opacity={stroke.kind === 'eraser' ? 0.4 : 1}
        ></path>
      {/each}
    </svg>
    {#each stickyNotes as note (note.id)}
      <div
        data-mol-id="whiteboard-canvas-sticky"
        class={cm.cn(cm.position('absolute'))}
        style={stickyStyle(note)}
      >
        {note.text}
      </div>
    {/each}
  </div>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</CanvasSurface>
