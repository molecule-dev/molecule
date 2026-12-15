/**
 * Range slider with a tiny mono-font value chip on the right of the
 * label row. Renders the canonical 1.5-tall accent-primary track.
 *
 * @module
 */

import { type JSX, type ReactNode, useId } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { RangeField, Text } from '@molecule/app-ui-react/elements'

import { NodeEditorSection } from './NodeEditorSection.js'

/** Props for {@link NodeEditorSlider}. */
export interface NodeEditorSliderProps {
  label: ReactNode
  value: number
  onChange: (next: number) => void
  min?: number
  max?: number
  step?: number
  /** Rendered as the trailing value chip; defaults to `value`. */
  valueDisplay?: ReactNode
  /** Optional extra content rendered inside the slider section below the track. */
  children?: ReactNode
  /** Extra classes merged onto the root wrapper. */
  className?: string
}

/** Range slider section. */
export function NodeEditorSlider({
  label,
  value,
  onChange,
  min = 0,
  max = 1,
  step = 0.1,
  valueDisplay: valueDisplayProp,
  children,
  className,
}: NodeEditorSliderProps): JSX.Element {
  const valueDisplay = slot(valueDisplayProp)
  const cm = getClassMap()
  // Names the range input through the section's `<label for>`.
  const inputId = useId()
  return (
    <NodeEditorSection
      label={label}
      htmlFor={inputId}
      className={className}
      trailing={
        <Text
          as="span"
          className={cm.cn(cm.textSize('xs'), cm.sp('px', 2), cm.nodeEditorPanelSliderValue)}
        >
          {valueDisplay ?? value}
        </Text>
      }
    >
      <RangeField
        id={inputId}
        aria-valuetext={typeof valueDisplay === 'string' ? valueDisplay : undefined}
        className={cm.cn(cm.w('full'), cm.h(1.5), cm.cursorPointer, cm.nodeEditorPanelSliderTrack)}
        min={min}
        max={max}
        step={step}
        type="range"
        value={value}
        onValueChange={onChange}
      />
      {children}
    </NodeEditorSection>
  )
}

export default NodeEditorSlider
