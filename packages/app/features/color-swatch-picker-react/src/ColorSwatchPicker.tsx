import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable } from '@molecule/app-ui-react/elements'

/** A single color option in the swatch picker with its value, CSS color, and optional label. */
export interface ColorSwatch {
  /** Value stored in state (can be the raw color or a semantic id). */
  value: string
  /** CSS color (any valid color string). */
  color: string
  /** Optional label shown as tooltip / aria-label. */
  label?: string
}

/** Props for {@link ColorSwatchPicker}. */
export interface ColorSwatchPickerProps {
  /** Swatch definitions. */
  swatches: ColorSwatch[]
  /** Currently selected swatch value. */
  value: string
  /** Called when a swatch is picked. */
  onChange: (value: string) => void
  /** Swatch diameter in pixels. Defaults to 28. */
  size?: number
  /** Gap between swatches. */
  gap?: 'xs' | 'sm' | 'md'
  /** Optional child rendered below (e.g. a live preview). */
  preview?: ReactNode
  /** Optional composable child content rendered below the swatches. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `aria-label` for the group. */
  ariaLabel?: string
}

/**
 * Grid of colored circles with single-select state. Used for tag
 * colors, label colors, theme accent swatches, etc.
 * @param props - Component props (see {@link ColorSwatchPickerProps}).
 */
export function ColorSwatchPicker({
  swatches,
  value,
  onChange,
  size = 28,
  gap = 'sm',
  preview,
  children,
  className,
  ariaLabel,
}: ColorSwatchPickerProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)}>
      <Box
        as="div"
        role="radiogroup"
        aria-label={ariaLabel}
        className={cm.flex({ align: 'center', gap, wrap: 'wrap' })}
      >
        {swatches.map((s) => {
          const selected = s.value === value
          return (
            <Pressable
              as="button"
              key={s.value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={s.label ?? s.value}
              data-mol-id={`color-swatch-${s.value}`}
              data-selected={selected ? 'true' : 'false'}
              onClick={() => onChange(s.value)}
              /* mol-bespoke-button: colour swatch, no label — the inline
                 background IS the caller's data (the colour being picked), not
                 a design token, and a `cm.button()` fill would hide it. Cursor
                 and the compact touch floor come from the ClassMap. */
              className={cm.cn(cm.roundedFull, cm.cursorPointer, cm.touchTargetCompact)}
              webStyle={{
                width: size,
                height: size,
                background: s.color,
                outline: selected ? '2px solid currentColor' : 'none',
                outlineOffset: 2,
                border: 'none',
              }}
            />
          )
        })}
      </Box>
      {preview}
      {children}
    </Box>
  )
}
