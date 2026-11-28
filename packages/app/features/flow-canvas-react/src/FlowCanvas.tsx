import { useEffect } from 'react'

import { Box } from '@molecule/app-ui-react/elements'

import type { FlowCanvasProps } from './flow-canvas.props.js'
import { type FlowCanvasPlatform, FlowCanvasView } from './FlowCanvasView.js'

export * from './flow-canvas.props.js'

/** The browser's original CSS grid paint. */
const web: FlowCanvasPlatform = {
  clickFallback: true,
  Grid: ({ viewport }) => (
    <Box
      as="div"
      aria-hidden
      data-mol-id="flow-canvas-grid"
      webStyle={{
        position: 'absolute',
        inset: '0px',
        backgroundImage: 'radial-gradient(circle, rgba(127,127,127,0.35) 1px, transparent 1px)',
        backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px`,
        backgroundPosition: `${viewport.x}px ${viewport.y}px`,
        pointerEvents: 'none',
      }}
    />
  ),
  PortPaint: () => null,
  Delete: () => null,
  useFrame: () => ({}),
  useDeleteShortcut(ref, remove, enabled) {
    useEffect(() => {
      if (!enabled) return
      const host = ref.current
      if (!(host instanceof HTMLElement)) return
      const view = host.ownerDocument.defaultView
      if (!view) return
      const onKey = (event: KeyboardEvent): void => {
        if (event.key !== 'Backspace' && event.key !== 'Delete') return
        const target = event.target
        if (
          target instanceof view.HTMLElement &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        )
          return
        remove()
      }
      view.addEventListener('keydown', onKey)
      return () => view.removeEventListener('keydown', onKey)
    }, [enabled, ref, remove])
  },
}

/**
 * Visual Flow editor with node selection, dragging, connecting, deletion, pan, and zoom.
 *
 * @param props - Component props.
 * @returns The Flow canvas.
 */
export function FlowCanvas(props: FlowCanvasProps): React.JSX.Element {
  return <FlowCanvasView {...props} platform={web} />
}
