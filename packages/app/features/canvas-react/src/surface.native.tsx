import type { JSX } from 'react'

import type { CanvasContact } from '@molecule/app-canvas-logic'

import { CanvasSurfaceView, type CanvasSurfaceViewProps } from './CanvasSurfaceView.js'

/** Portable props for the native canvas, including its acquired background contact. */
export interface CanvasSurfaceProps extends CanvasSurfaceViewProps {
  /** Receives the acquired background contact on a device. */
  onBackgroundPointerDown?: (contact: CanvasContact) => void
}

/**
 * Pan and zoom a device canvas, projecting children into canvas coordinates.
 *
 * @param props - Surface options.
 * @returns The canvas surface element.
 */
export function CanvasSurface({
  onBackgroundPointerDown,
  onBackgroundContact,
  ...props
}: CanvasSurfaceProps): JSX.Element {
  const notify =
    onBackgroundPointerDown || onBackgroundContact
      ? (contact: CanvasContact): void => {
          onBackgroundPointerDown?.(contact)
          onBackgroundContact?.(contact)
        }
      : undefined
  return <CanvasSurfaceView {...props} onBackgroundContact={notify} />
}
