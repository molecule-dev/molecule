import type { JSX } from 'react'
import { useRef } from 'react'

import type { CanvasContact } from '@molecule/app-canvas-logic'
import { Box } from '@molecule/app-ui-react/elements'

import { CanvasNodeView, type CanvasNodeViewProps } from './CanvasNodeView.js'
import type { CanvasItemId } from './types.js'

/** Props for a node on a device. */
export interface CanvasNodeProps extends CanvasNodeViewProps {
  /** Reports the stationary primary contact that activated the node. */
  onSelect?: (id: CanvasItemId | undefined, contact: CanvasContact) => void
}

/**
 * A positioned canvas node with tap selection, dragging and an optional resize grip.
 *
 * @param props - Node options.
 * @returns The canvas node element.
 */
export function CanvasNode({
  onSelect,
  onSelectContact,
  secondaryAction,
  ...props
}: CanvasNodeProps): JSX.Element {
  const pendingTap = useRef<{ id: CanvasItemId | undefined; contact: CanvasContact } | null>(null)
  const select = (id: CanvasItemId | undefined, contact: CanvasContact): void => {
    onSelect?.(id, contact)
    onSelectContact?.(id, contact)
  }
  return (
    <CanvasNodeView
      {...props}
      nativeResize
      onSurfaceSelect={select}
      onSelectContact={(id, contact) => {
        if (secondaryAction) pendingTap.current = { id, contact }
        else select(id, contact)
      }}
      renderFrame={(frame) => {
        if (!secondaryAction) return <Box {...frame} />
        return (
          <Box
            {...frame}
            onClick={() => {
              const tap = pendingTap.current
              pendingTap.current = null
              if (tap) select(tap.id, tap.contact)
            }}
            secondaryAction={{
              label: secondaryAction.label,
              run() {
                pendingTap.current = null
                secondaryAction.run()
              },
            }}
          />
        )
      }}
    />
  )
}
