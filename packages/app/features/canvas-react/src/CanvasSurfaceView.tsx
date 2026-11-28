import type { JSX, ReactNode, Ref } from 'react'
import { useCallback, useRef, useState } from 'react'

import {
  type CanvasContact,
  canvasZoomSample,
  createCanvasSurfaceDrag,
  zoomViewport,
} from '@molecule/app-canvas-logic'
import { useTranslation } from '@molecule/app-react'
import { type BoxProps, type ElementDrag, type ElementHandle, getClassMap } from '@molecule/app-ui'
import { Box, useElementLayoutEffect } from '@molecule/app-ui-react/elements'

import { useCanvasViewport } from './hooks.js'
import { type CanvasNodeHits, CanvasViewportScope, pickCanvasNode } from './scene.js'
import type { CanvasViewport, ViewportLimits } from './types.js'

/** The props shared by the web and device surface. */
export interface CanvasSurfaceViewProps {
  /** Controlled viewport. */
  viewport?: CanvasViewport
  /** Initial uncontrolled viewport. */
  initialViewport?: CanvasViewport
  /** Reports the constrained viewport. */
  onViewportChange?: (next: CanvasViewport) => void
  /** Optional bounds and zoom range. */
  limits?: ViewportLimits
  /** Scale multiplier per wheel tick, default 1.1. */
  zoomFactor?: number
  /** Enables background pan by primary drag. */
  panOnDrag?: boolean
  /** Receives content contact samples in the untransformed frame. */
  contentDrag?: ElementDrag
  /** Reports an acquired background contact. */
  onBackgroundContact?: (contact: CanvasContact) => void
  /** Width of the surface in logical pixels. */
  width: number
  /** Height of the surface in logical pixels. */
  height: number
  /** Accessible name of the surface. */
  ariaLabel?: string
  /** Content placed within the canvas-coordinate layer. */
  children?: ReactNode
  /** Extra ClassMap classes. */
  className?: string
}

/** The kit Box props shared by the surface and node boundaries. */
export type CanvasFrameProps = BoxProps<ReactNode> & { as: 'div'; ref?: Ref<ElementHandle> }

/** Drawing options supplied only by the renderer entry. */
interface SurfaceViewAdapter {
  /** Keeps the original browser transform serialization and zero-sized layer. */
  web?: boolean
  /** Attaches a browser callback without including its host types in shared code. */
  renderFrame?: (props: CanvasFrameProps) => JSX.Element
}

/**
 * One canvas tree shared by both React renderers. The outer Box owns input and remains unscaled.
 *
 * @param props - Shared surface props and the renderer's boundary adapter.
 * @returns The interactive canvas.
 */
export function CanvasSurfaceView({
  viewport: controlledViewport,
  initialViewport,
  onViewportChange,
  limits,
  zoomFactor = 1.1,
  panOnDrag = true,
  contentDrag,
  onBackgroundContact,
  width,
  height,
  ariaLabel,
  children,
  className,
  web,
  renderFrame = (frame) => <Box {...frame} />,
}: CanvasSurfaceViewProps & SurfaceViewAdapter): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [nodes] = useState(() => new Map<string, CanvasNodeHits>())
  const register = useCallback(
    (key: string, hits: CanvasNodeHits): (() => void) => {
      nodes.set(key, hits)
      return () => {
        nodes.delete(key)
      }
    },
    [nodes],
  )
  const eventViewport = useRef<CanvasViewport>(undefined)
  const { viewport, panBy, setViewport } = useCanvasViewport({
    initial: initialViewport,
    limits,
    value: controlledViewport,
    onChange(next) {
      eventViewport.current = controlledViewport ?? next
      onViewportChange?.(next)
    },
  })

  const currentViewport = (): CanvasViewport => eventViewport.current ?? viewport
  const options = {
    contentDrag,
    panOnDrag,
    onBackgroundContact,
    panBy,
    pickDrag: web
      ? undefined
      : (contact: CanvasContact) => pickCanvasNode(nodes, contact, currentViewport),
  }
  const latest = useRef(options)
  useElementLayoutEffect(() => {
    latest.current = options
    eventViewport.current = viewport
  })
  const [drag] = useState(() => createCanvasSurfaceDrag(() => latest.current))
  const zoom = viewport.zoom || 1
  const layer = (
    <Box
      as="div"
      data-mol-id="canvas-surface-inner"
      data-canvas-zoom={viewport.zoom}
      data-canvas-x={viewport.x}
      data-canvas-y={viewport.y}
      style={
        web
          ? { position: 'absolute', top: 0, left: 0 }
          : {
              position: 'absolute',
              top: 0,
              left: 0,
              width: Math.max(width, width / zoom + viewport.x),
              height: Math.max(height, height / zoom + viewport.y),
              contentTransform: {
                translateX: -viewport.x * viewport.zoom,
                translateY: -viewport.y * viewport.zoom,
                scale: viewport.zoom,
              },
            }
      }
      webStyle={
        web
          ? {
              transformOrigin: '0 0',
              transform: `scale(${viewport.zoom}) translate(${-viewport.x}px, ${-viewport.y}px)`,
              width: 0,
              height: 0,
            }
          : undefined
      }
    >
      <CanvasViewportScope.Provider value={{ viewport, register: web ? undefined : register }}>
        {children}
      </CanvasViewportScope.Provider>
    </Box>
  )
  return renderFrame({
    as: 'div',
    role: 'application',
    'aria-label': ariaLabel ?? t('canvas.aria.surface', {}, { defaultValue: 'Canvas surface' }),
    'data-mol-id': 'canvas-surface',
    className: cm.cn(cm.position('relative'), cm.surfaceSecondary, className),
    webStyle: { position: 'relative', overflow: 'hidden', touchAction: 'none', width, height },
    drag: !web || contentDrag || panOnDrag || onBackgroundContact ? drag : undefined,
    zoom: {
      wheel: 'all',
      onZoom(sample) {
        const { factor, from, at } = canvasZoomSample(sample, zoomFactor)
        const current = currentViewport()
        const next = zoomViewport(current, factor, from, at, limits)
        if (next !== current) setViewport(next)
      },
    },
    children: layer,
  })
}
