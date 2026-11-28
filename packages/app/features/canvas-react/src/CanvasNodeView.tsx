import type { JSX, ReactNode } from 'react'
import { useContext, useId, useRef, useState } from 'react'

import { type CanvasContact, createCanvasNodeInteraction } from '@molecule/app-canvas-logic'
import { useTranslation } from '@molecule/app-react'
import { type BoxProps, type ElementHandle, getClassMap } from '@molecule/app-ui'
import {
  Box,
  measureElement,
  observeElementViewport,
  Pressable,
  useElementLayoutEffect,
} from '@molecule/app-ui-react/elements'

import type { CanvasFrameProps } from './CanvasSurfaceView.js'
import { type CanvasNodeHits, CanvasViewportScope } from './scene.js'
import type { CanvasDragInfo, CanvasItemId, CanvasResizeInfo, Point, Size } from './types.js'

/** Options accepted by both React renderers. */
export interface CanvasNodeViewProps {
  /** Optional public id, left undefined for anonymous nodes. */
  id?: CanvasItemId
  /** Node position in canvas-space. */
  position: Point
  /** Explicit size, or content sizing when omitted. */
  size?: Size
  /** Whether the node is selected. */
  selected?: boolean
  /** Called when an owned stationary contact is released. */
  onSelectContact?: (id: CanvasItemId | undefined, contact: CanvasContact) => void
  /** Reports world-space drag positions and deltas. */
  onDrag?: (info: CanvasDragInfo) => void
  /** Reports the size of an active or completed resize. */
  onResize?: (info: CanvasResizeInfo) => void
  /** Secondary activation through double click, double tap or a native accessibility action. */
  secondaryAction?: BoxProps['secondaryAction']
  /** Optional accessible name. */
  ariaLabel?: string
  /** Content rendered at the node's position. */
  children?: ReactNode
  /** Extra ClassMap classes. */
  className?: string
}

interface NodeViewAdapter {
  /** Preserves a manually authored canvas zoom on a standalone web node. */
  getStandaloneZoom?: () => number
  /** Allows the browser entry to attach genuine React events to the boundary. */
  renderFrame?: (props: CanvasFrameProps) => JSX.Element
  /** Enables the device's assistive resize action without changing the web grip. */
  nativeResize?: boolean
  /** Receives a tap routed to this node through the surface's geometric hit. */
  onSurfaceSelect?: CanvasNodeViewProps['onSelectContact']
}

/**
 * One node body and grip for both renderers. Both defer pointer ownership to the kit.
 *
 * @param props - The current node props.
 * @returns The positioned and accessible node.
 */
export function CanvasNodeView({
  id,
  position,
  size,
  selected,
  onSelectContact,
  onDrag,
  onResize,
  secondaryAction,
  ariaLabel,
  children,
  className,
  getStandaloneZoom,
  renderFrame = (frame) => <Box {...frame} />,
  nativeResize,
  onSurfaceSelect,
}: CanvasNodeViewProps & NodeViewAdapter): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const canvas = useContext(CanvasViewportScope)
  const register = canvas?.register
  const viewport = canvas?.viewport
  const frame = useRef<ElementHandle>(null)
  const measured = useRef<Size | undefined>(undefined)
  const descriptionId = useId()
  const options = {
    position,
    size,
    get zoom() {
      return viewport?.zoom ?? getStandaloneZoom?.() ?? 1
    },
    select: (point: CanvasContact) => onSelectContact?.(id, point),
    selectFromSurface: (point: CanvasContact) => (onSurfaceSelect ?? onSelectContact)?.(id, point),
    move: onDrag,
    resize: onResize,
  }
  const latest = useRef(options)
  useElementLayoutEffect(() => {
    latest.current = options
  })
  const [interaction] = useState(() => createCanvasNodeInteraction(() => latest.current))
  const gripLabel = t('canvas.aria.resizeHandle', {}, { defaultValue: 'Resize node' })

  useElementLayoutEffect(() => {
    if (!register || size || !frame.current) return
    const handle = frame.current
    let current = true
    let request = 0
    const observe = observeElementViewport(
      handle,
      () => {
        const attempt = ++request
        const scale = viewport?.zoom || 1
        measureElement(handle, ({ width, height }) => {
          if (current && request === attempt)
            measured.current = { width: width / scale, height: height / scale }
        })
      },
      true,
    )
    return () => {
      current = false
      observe()
    }
  }, [children, register, size, viewport?.zoom])

  useElementLayoutEffect(() => {
    if (!register) return
    const hits: CanvasNodeHits = () => {
      const options = latest.current
      const size = options.size ?? measured.current
      if (!size) return []
      const { position } = options
      const bounds = { ...position, ...size }
      const result: ReturnType<CanvasNodeHits> = [
        {
          key: descriptionId,
          kind: 'node',
          shape: { kind: 'rect', ...bounds },
          value: { bounds, drag: interaction.surfaceBody },
        },
      ]
      if (options.resize && options.size) {
        const grip = {
          x: position.x + size.width - 12,
          y: position.y + size.height - 12,
          width: 12,
          height: 12,
        }
        result.push({
          key: `${descriptionId}-grip`,
          kind: 'resize',
          ownerKey: descriptionId,
          shape: { kind: 'rect', ...grip },
          value: { bounds: grip, drag: interaction.grip },
        })
      }
      return result
    }
    const remove = register(descriptionId, hits)
    return () => {
      remove()
      interaction.cancel()
    }
  }, [descriptionId, interaction, register])

  return renderFrame({
    as: 'div',
    ref: register && !size ? frame : undefined,
    role: 'group',
    'aria-label': ariaLabel ?? t('canvas.aria.node', {}, { defaultValue: 'Canvas node' }),
    'aria-describedby': selected ? descriptionId : undefined,
    'data-mol-id': id ? `canvas-node-${id}` : 'canvas-node',
    'data-canvas-node-id': id,
    'data-selected': selected ? 'true' : undefined,
    className: cm.cn(cm.position('absolute'), className),
    style: {
      position: 'absolute',
      left: position.x,
      top: position.y,
      width: size?.width,
      height: size?.height,
    },
    webStyle: { touchAction: 'none' },
    drag: interaction.body,
    secondaryAction,
    children: (
      <>
        {children}
        {selected ? (
          <Box as="span" id={descriptionId} hidden>
            {t('canvas.aria.nodeSelected', {}, { defaultValue: 'Selected' })}
          </Box>
        ) : null}
        {onResize && size ? (
          <Pressable
            as="div"
            role="button"
            aria-label={gripLabel}
            data-mol-id={id ? `canvas-node-resize-handle-${id}` : 'canvas-node-resize-handle'}
            style={{ position: 'absolute', right: 0, bottom: 0, width: 12, height: 12 }}
            webStyle={{ cursor: 'se-resize', touchAction: 'none' }}
            drag={interaction.grip}
            secondaryAction={
              nativeResize
                ? { label: gripLabel, run: () => interaction.resizeBy({ x: 1, y: 1 }) }
                : undefined
            }
          />
        ) : null}
      </>
    ),
  })
}
