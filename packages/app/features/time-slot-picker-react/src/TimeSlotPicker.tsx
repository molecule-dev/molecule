import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Represents a single selectable time slot with an optional meta line and disabled state. */
export interface TimeSlot {
  id: string
  /** Display label — `'14:00–16:00'`, `'Morning (9–12)'`, etc. */
  label: ReactNode
  /** Optional secondary line — date, fee, capacity. */
  meta?: ReactNode
  /** When true, slot is disabled (full / past / unavailable). */
  disabled?: boolean
}

/** Props for the {@link TimeSlotPicker} component. */
export interface TimeSlotPickerProps {
  slots: TimeSlot[]
  /** Currently selected slot id. */
  selectedId?: string
  /** Called when an enabled slot is picked. */
  onSelect: (slot: TimeSlot) => void
  /** Layout — `'list'` stacks vertically (mobile), `'grid'` lays out in columns. */
  layout?: 'list' | 'grid'
  /** Grid column count (only for `layout='grid'`). */
  columns?: 2 | 3 | 4
  /** Optional title above the slots. */
  title?: ReactNode
  /** Optional custom content rendered inside the picker. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Picker for delivery / appointment / reservation time slots. Each slot
 * shows a label + optional secondary meta (date, fee, remaining
 * capacity). Disabled slots are dimmed and not clickable.
 * @param props - Component props (see {@link TimeSlotPickerProps}).
 */
export function TimeSlotPicker({
  slots,
  selectedId,
  onSelect,
  layout = 'list',
  columns = 2,
  title: titleProp,
  children,
  className,
}: TimeSlotPickerProps): JSX.Element {
  const title = slot(titleProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box as="div" className={cm.cn(cm.stack(2), className)}>
      {title && (
        <Text as="h3" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
          {title}
        </Text>
      )}
      <Box
        as="div"
        role="radiogroup"
        aria-label={
          typeof title === 'string' ? title : t('timeSlot.aria', {}, { defaultValue: 'Time slots' })
        }
        className={layout === 'grid' ? cm.grid({ cols: columns, gap: 'sm' }) : cm.stack(2)}
      >
        {slots.map((s) => {
          const selected = s.id === selectedId
          return (
            <Pressable
              as="button"
              key={s.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={s.disabled}
              onClick={() => !s.disabled && onSelect(s)}
              className={cm.cn(
                cm.flex({ direction: 'col', align: 'start' }),
                cm.sp('p', 3),
                cm.textSize('sm'),
                selected ? cm.fontWeight('semibold') : cm.fontWeight('medium'),
              )}
              webStyle={s.disabled ? { opacity: 0.4 } : undefined}
            >
              <Box as="span">{s.label}</Box>
              {s.meta && (
                <Box as="span" className={cm.textSize('xs')}>
                  {s.meta}
                </Box>
              )}
            </Pressable>
          )
        })}
      </Box>
      {children}
    </Box>
  )
}
