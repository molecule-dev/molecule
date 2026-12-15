import type { ReactElement } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap, type WebStyle } from '@molecule/app-ui'
import { Box, Pressable } from '@molecule/app-ui-react/elements'

import type { DayTimelineEvent, DayTimelineProps } from './types.js'

/**
 * Format a fractional 24h hour as `H AM/PM` (e.g. `9.5` → `9:30 AM`).
 *
 * @param hour - Fractional 24h hour value.
 * @returns A short clock-style label.
 */
export function formatHour(hour: number): string {
  if (!Number.isFinite(hour)) return ''
  const clamped = Math.max(0, hour)
  let hh = Math.floor(clamped)
  let mm = Math.round((clamped - hh) * 60)
  if (mm === 60) {
    hh += 1
    mm = 0
  }
  const period = hh >= 12 ? 'PM' : 'AM'
  const display = ((hh + 11) % 12) + 1
  return mm === 0 ? `${display} ${period}` : `${display}:${String(mm).padStart(2, '0')} ${period}`
}

/**
 * Vertical 24h day-of-events timeline. Events are absolutely positioned
 * over a 1-hour-tick axis; their height reflects duration. Designed for
 * itinerary planners, daily agendas, and schedule views.
 *
 * Pure presentation — drag-to-resize and click-to-add-event are out of
 * scope here (parents wire those via `event.onClick` and external pointer
 * handlers if needed).
 *
 * `children` render inside the timeline's root, after the event rail, as
 * further grid items of that root.
 *
 * @param props - Component props.
 * @returns The rendered timeline element.
 *
 * @example
 * ```tsx
 * <DayTimeline
 *   startHour={7}
 *   endHour={22}
 *   events={[
 *     { id: 'a', title: 'Stand-up', startHour: 9, endHour: 9.5 },
 *     // data: the caller picks each event's accent, so the hex stays a literal.
 *     { id: 'b', title: 'Flight to LAX', startHour: 13, endHour: 16, accentColor: '#3366ff' },
 *   ]}
 * />
 * ```
 */
export function DayTimeline({
  events,
  startHour = 0,
  endHour = 24,
  pxPerHour = 60,
  showAxisLabels = true,
  dataMolId,
  className,
  children,
}: DayTimelineProps): ReactElement {
  const cm = getClassMap()
  const { t } = useTranslation()

  const safeStart = Math.max(0, Math.min(24, startHour))
  const safeEnd = Math.max(safeStart + 1, Math.min(24, endHour))
  const totalHours = safeEnd - safeStart
  const totalHeight = totalHours * pxPerHour

  // Pre-build hour ticks.
  const ticks: number[] = []
  for (let h = Math.ceil(safeStart); h < safeEnd; h += 1) ticks.push(h)

  const wrapperClass = cm.cn(className)

  const wrapperStyle: WebStyle = {
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: showAxisLabels ? '64px 1fr' : '1fr',
    minHeight: totalHeight,
  }

  const axisStyle: WebStyle = {
    position: 'relative',
    height: totalHeight,
  }

  const railStyle: WebStyle = {
    position: 'relative',
    height: totalHeight,
  }

  return (
    <Box
      as="div"
      className={wrapperClass}
      data-mol-id={dataMolId ?? 'day-timeline'}
      role="list"
      aria-label={t('dayTimeline.group', {}, { defaultValue: 'Day timeline' })}
      webStyle={wrapperStyle}
    >
      {showAxisLabels && (
        <Box as="div" webStyle={axisStyle} aria-hidden>
          {ticks.map((h) => {
            const top = (h - safeStart) * pxPerHour
            return (
              <Box
                as="div"
                key={`tick-${h}`}
                data-axis-tick={h}
                className={cm.cn(cm.textSize('xs'), cm.textMuted)}
                webStyle={{
                  position: 'absolute',
                  top,
                  right: 8,
                  transform: 'translateY(-50%)',
                }}
              >
                {formatHour(h)}
              </Box>
            )
          })}
        </Box>
      )}

      <Box
        as="div"
        className={showAxisLabels ? cm.borderL : undefined}
        webStyle={railStyle}
        data-mol-id="day-timeline-rail"
      >
        {ticks.map((h) => {
          const top = (h - safeStart) * pxPerHour
          return (
            <Box
              as="div"
              key={`gridline-${h}`}
              aria-hidden
              className={cm.bgBorder}
              webStyle={{
                position: 'absolute',
                top,
                left: 0,
                right: 0,
                height: 1,
              }}
            />
          )
        })}

        {events.map((ev) => (
          <DayEvent key={ev.id} event={ev} startHour={safeStart} pxPerHour={pxPerHour} t={t} />
        ))}
      </Box>
      {children}
    </Box>
  )
}

type TranslateFn = (
  key: string,
  values?: Record<string, string | number | boolean | Date>,
  options?: { defaultValue?: string },
) => string

interface DayEventProps {
  event: DayTimelineEvent
  startHour: number
  pxPerHour: number
  t: TranslateFn
}

/**
 * One absolutely-positioned event card.
 *
 * @param props - Internal sub-props.
 * @returns The rendered event card.
 */
function DayEvent({ event, startHour, pxPerHour, t }: DayEventProps): ReactElement {
  const cm = getClassMap()
  const safeEnd = Math.max(event.endHour, event.startHour + 0.25)
  const top = (event.startHour - startHour) * pxPerHour
  const height = Math.max(20, (safeEnd - event.startHour) * pxPerHour)

  // The card's paper is the theme's secondary surface; the accent bar reads
  // the event's own `accentColor` when it has one, and is the brand primary
  // otherwise (the recipe's `primary` tone).
  const tone = event.accentColor ? 'custom' : 'primary'

  // The listitem is a plain container (ARIA forbids a `listitem` to be a
  // button, and jsx-a11y forbids its handlers): it carries the card's
  // geometry and look only. The interaction lives on an inner element that
  // fills the card — a native button when the event is clickable, a plain
  // content block otherwise (nothing to activate, nothing to focus).
  const cardStyle: WebStyle = {
    position: 'absolute',
    top,
    left: 6,
    right: 6,
    height,
    borderRadius: 6,
    overflow: 'hidden',
    // The event's accent color drives an inset bar (DESIGN.md → "Accent
    // bars"), not a hard border-left. Without it the bar is the brand
    // primary, through the recipe's `primary` tone.
    ...(event.accentColor ? { ['--mol-accent' as string]: event.accentColor } : {}),
  }

  // Fills the card so the whole surface is the click target. The 30px left
  // padding keeps the text clear of the accent bar's inset (`ACCENT_BAR`'s
  // `pl-[30px]` sits on the listitem above, not on this element).
  const contentStyle: WebStyle = {
    position: 'absolute',
    inset: 0,
    padding: '0.4rem 0.6rem 0.4rem 30px',
    font: 'inherit',
    color: 'inherit',
    textAlign: 'left',
  }

  const ariaLabel = t(
    'dayTimeline.event',
    {
      title: typeof event.title === 'string' ? event.title : '',
      start: formatHour(event.startHour),
      end: formatHour(safeEnd),
    },
    { defaultValue: '{{title}} from {{start}} to {{end}}' },
  )

  const content = (
    <>
      <Box as="div" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
        {event.title}
      </Box>
      {event.subtitle && (
        <Box as="div" className={cm.accentCardLabel({ tone })}>
          {event.subtitle}
        </Box>
      )}
    </>
  )

  return (
    <Box
      as="div"
      role="listitem"
      data-event-id={event.id}
      data-mol-id="day-timeline-event"
      aria-label={ariaLabel}
      className={cm.cn(cm.accentCard({ tone }), cm.surfaceSecondary)}
      webStyle={cardStyle}
    >
      {event.onClick ? (
        <Pressable
          as="button"
          type="button"
          data-mol-id="day-timeline-event-action"
          aria-label={ariaLabel}
          // A native button: Enter and Space activate it with a click.
          onClick={event.onClick}
          /* mol-bespoke-button: the whole event card is the control — a
             cm.button() CTA recipe would restyle it as a solid pill. This
             button is transparent over the card's own surface tint and
             contributes no look of its own; flex column top-aligns text to
             match the non-clickable card, and negative outlineOffset keeps
             focus rings inside the card's overflow:hidden. */
          webStyle={{
            ...contentStyle,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            justifyContent: 'flex-start',
            border: 'none',
            outlineOffset: '-2px',
            cursor: 'pointer',
            background: 'transparent',
          }}
        >
          {content}
        </Pressable>
      ) : (
        <Box as="div" webStyle={contentStyle}>
          {content}
        </Box>
      )}
    </Box>
  )
}
