import type { JSX, PointerEvent as ReactPointerEvent } from 'react'
import { useRef } from 'react'

import { Box } from '@molecule/app-ui-react/elements'

import { CanvasNodeView, type CanvasNodeViewProps } from './CanvasNodeView.js'
import type { CanvasItemId } from './types.js'

/** Canvas node props with the original browser pointer callback. */
export interface CanvasNodeProps extends CanvasNodeViewProps {
  /** Called with the node id and the original React event when an owned tap is released. */
  onSelect?: (id: CanvasItemId | undefined, event: ReactPointerEvent<HTMLDivElement>) => void
}

/**
 * A positioned canvas node with tap selection, dragging and an optional resize grip.
 *
 * @param props - Node options and the original React pointer callback.
 * @returns The canvas node element.
 */
export function CanvasNode({ onSelect, onSelectContact, ...props }: CanvasNodeProps): JSX.Element {
  const target = useRef<HTMLDivElement>(null)
  const pointer = useRef<{ id: number; selected: boolean } | null>(null)
  return (
    <CanvasNodeView
      {...props}
      getStandaloneZoom={() => {
        // Preserve manually authored data-canvas-zoom ancestors for standalone web consumers.
        const zoom = Number.parseFloat(
          target.current?.closest('[data-canvas-zoom]')?.getAttribute('data-canvas-zoom') ?? '',
        )
        return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
      }}
      onSelectContact={(id, contact) => {
        onSelectContact?.(id, contact)
        const current = pointer.current
        if (current) {
          current.selected = true
          queueMicrotask(() => {
            if (pointer.current === current) pointer.current = null
          })
        }
      }}
      renderFrame={(frame) => (
        <Box
          {...frame}
          webPointer={{
            down(event) {
              target.current = event.currentTarget
              pointer.current = { id: event.pointerId, selected: false }
            },
            up(event) {
              const current = pointer.current
              if (current?.selected && current.id === event.pointerId) {
                pointer.current = null
                onSelect?.(props.id, event)
              }
            },
          }}
        />
      )}
    />
  )
}
