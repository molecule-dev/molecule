import type { JSX, PointerEvent as ReactPointerEvent } from 'react'

import { Box } from '@molecule/app-ui-react/elements'

import { CanvasSurfaceView, type CanvasSurfaceViewProps } from './CanvasSurfaceView.js'

/** Canvas surface props with the original browser pointer callback. */
export interface CanvasSurfaceProps extends CanvasSurfaceViewProps {
  /** Called with the browser event when the empty surface receives a pointer press. */
  onBackgroundPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void
}

/**
 * Pan and zoom a canvas surface, projecting children into canvas coordinates.
 *
 * @param props - Surface options and browser compatibility callbacks.
 * @returns The canvas surface element.
 */
export function CanvasSurface({
  onBackgroundPointerDown,
  ...props
}: CanvasSurfaceProps): JSX.Element {
  return (
    <CanvasSurfaceView
      {...props}
      web
      renderFrame={(frame) => (
        <Box
          {...frame}
          webPointer={{
            down(event) {
              const background = event.currentTarget === event.target
              if (background) onBackgroundPointerDown?.(event)
              return background || props.contentDrag !== undefined
            },
          }}
        />
      )}
    />
  )
}
