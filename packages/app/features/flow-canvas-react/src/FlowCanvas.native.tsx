import { useCallback, useId, useState } from 'react'

import type { Size } from '@molecule/app-canvas-logic'
import { FLOW_PORT_RADIUS } from '@molecule/app-canvas-logic/flow'
import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import {
  Circle,
  measureElement,
  observeElementViewport,
  Pressable,
  Rect,
  Svg,
  SvgDefs,
  SvgPattern,
  useElementLayoutEffect,
} from '@molecule/app-ui-react/elements'

import type { FlowCanvasProps } from './flow-canvas.props.js'
import { type FlowCanvasPlatform, FlowCanvasView } from './FlowCanvasView.js'
import type { FlowViewport } from './types.js'

export * from './flow-canvas.props.js'

/** Draws the same dot radius, scaled spacing and screen translation as the web grid. */
function DeviceGrid({ viewport }: { viewport: FlowViewport }): React.JSX.Element {
  const id = useId()
  const step = 24 * viewport.zoom
  return (
    <Svg
      aria-hidden
      data-mol-id="flow-canvas-grid"
      width="100%"
      height="100%"
      style={{ pointerEvents: 'none' }}
      webStyle={{ position: 'absolute', left: 0, top: 0 }}
    >
      <SvgDefs>
        <SvgPattern
          id={id}
          x={viewport.x}
          y={viewport.y}
          width={step}
          height={step}
          patternUnits="userSpaceOnUse"
        >
          <Circle cx={step / 2} cy={step / 2} r={1} fill="rgba(127,127,127,0.35)" />
        </SvgPattern>
      </SvgDefs>
      <Rect width="100%" height="100%" fill={`url(#${id})`} />
    </Svg>
  )
}

/** Native ink comes from the same SVG text color as the edges. */
function DevicePortPaint(): React.JSX.Element {
  return (
    <Svg aria-hidden width="100%" height="100%" style={{ pointerEvents: 'none' }}>
      <Circle
        cx={FLOW_PORT_RADIUS}
        cy={FLOW_PORT_RADIUS}
        r={FLOW_PORT_RADIUS}
        fill="currentColor"
      />
    </Svg>
  )
}

/** Device action for either a node or an edge selected by touch or accessibility. */
function DeviceDelete({ remove }: { remove: () => void }): React.JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Pressable
      as="button"
      type="button"
      data-mol-id="flow-canvas-delete"
      style={{ position: 'absolute', right: 8, bottom: 8 }}
      className={cm.button({ size: 'sm', variant: 'outline' })}
      onClick={remove}
    >
      {t('common.delete', {}, { defaultValue: 'Delete' })}
    </Pressable>
  )
}

const native: FlowCanvasPlatform = {
  clickFallback: false,
  Grid: DeviceGrid,
  PortPaint: DevicePortPaint,
  Delete: DeviceDelete,
  useDeleteShortcut: () => undefined,
  useFrame(ref) {
    const [size, setSize] = useState<Size>()
    const onContactBounds = useCallback(({ width, height }: Size) => {
      if (width > 0 && height > 0) {
        setSize((previous) =>
          previous?.width === width && previous.height === height ? previous : { width, height },
        )
      }
    }, [])
    useElementLayoutEffect(() => {
      const host = ref.current
      if (!host) return
      let version = 0
      const unsubscribe = observeElementViewport(
        host,
        () => {
          const request = ++version
          measureElement(host, (box) => {
            if (request === version) onContactBounds(box)
          })
        },
        true,
      )
      return () => {
        version++
        unsubscribe()
      }
    }, [ref, onContactBounds])
    return { size, onContactBounds }
  },
}

/**
 * Visual Flow editor for React Native.
 *
 * @param props - Component props.
 * @returns The Flow canvas.
 */
export function FlowCanvas(props: FlowCanvasProps): React.JSX.Element {
  return <FlowCanvasView {...props} platform={native} />
}
