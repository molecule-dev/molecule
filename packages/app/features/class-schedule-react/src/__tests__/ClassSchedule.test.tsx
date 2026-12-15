// @vitest-environment jsdom

import { act, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import {
  assignLanes,
  ClassSchedule,
  formatHourLabel,
  type ScheduleEvent,
} from '../ClassSchedule.js'

/**
 * Build a UIClassMap stub via Proxy: `cn(...)` joins truthy strings,
 * every other property/method access returns its key as a string token.
 *
 * @returns A stub UIClassMap suitable for tests.
 */
function buildStubClassMap(): UIClassMap {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      const token = String(prop)
      const fn = (..._args: unknown[]): string => token
      return new Proxy(fn, {
        get(_t, key) {
          if (key === Symbol.toPrimitive || key === 'toString') return () => token
          return undefined
        },
      })
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

/**
 * Wrap children in `I18nProvider` so `useTranslation()` works.
 *
 * @param props - Wrapper props.
 * @param props.children - Children to wrap.
 * @returns The wrapped element tree.
 */
function Wrap({ children }: { children: ReactNode }): React.ReactElement {
  return <I18nProvider provider={createSimpleI18nProvider('en')}>{children}</I18nProvider>
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

describe('formatHourLabel', () => {
  it('formats hours and minutes with zero-padding', () => {
    expect(formatHourLabel(0)).toBe('00:00')
    expect(formatHourLabel(540)).toBe('09:00')
    expect(formatHourLabel(545)).toBe('09:05')
    expect(formatHourLabel(13 * 60 + 30)).toBe('13:30')
  })

  it('handles negative, fractional, and non-finite minutes safely', () => {
    expect(formatHourLabel(Number.NaN)).toBe('00:00')
    expect(formatHourLabel(Number.POSITIVE_INFINITY)).toBe('00:00')
    expect(formatHourLabel(-15)).toBe('00:00')
    expect(formatHourLabel(545.7)).toBe('09:05')
  })
})

describe('assignLanes', () => {
  it('assigns lane 0 / lanes 1 to non-overlapping events', () => {
    const result = assignLanes([
      { start: 540, end: 600 },
      { start: 660, end: 720 },
    ])
    expect(result).toEqual([
      { event: { start: 540, end: 600 }, lane: 0, lanes: 1 },
      { event: { start: 660, end: 720 }, lane: 0, lanes: 1 },
    ])
  })

  it('splits two overlapping events into lanes 0 and 1', () => {
    const result = assignLanes([
      { start: 540, end: 660 },
      { start: 600, end: 720 },
    ])
    expect(result).toHaveLength(2)
    expect(result[0].lanes).toBe(2)
    expect(result[1].lanes).toBe(2)
    const lanes = result.map((r) => r.lane).sort()
    expect(lanes).toEqual([0, 1])
  })

  it('reuses lane 0 after the previous group ends', () => {
    const result = assignLanes([
      { start: 540, end: 600 },
      { start: 555, end: 595 },
      { start: 720, end: 780 },
    ])
    const reuse = result.find((r) => r.event.start === 720)!
    expect(reuse.lane).toBe(0)
    expect(reuse.lanes).toBe(1)
  })

  it('preserves input order in the returned array', () => {
    const result = assignLanes([
      { start: 600, end: 720 },
      { start: 540, end: 660 },
    ])
    expect(result[0].event.start).toBe(600)
    expect(result[1].event.start).toBe(540)
  })
})

describe('<ClassSchedule>', () => {
  const events: ScheduleEvent[] = [
    {
      id: 'math',
      weekday: 1,
      start: 9 * 60,
      end: 10 * 60,
      title: 'Math',
      subtitle: 'Room 4B',
      meta: 'Mr. Smith',
    },
    { id: 'eng', weekday: 3, start: 11 * 60, end: 12 * 60, title: 'English' },
  ]

  it('renders the schedule region with an aria-label', () => {
    const { getByRole } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    // A `group`, not a `grid`: the layout is a CSS grid with no rows and no
    // grid keyboard model, so `role="grid"` would promise one.
    const grid = getByRole('group', { name: 'Weekly class schedule' })
    expect(grid.getAttribute('data-mol-id')).toBe('class-schedule')
    expect(grid.getAttribute('aria-label')).toBe('Weekly class schedule')
  })

  it('names each day column by its weekday header', () => {
    const { getByRole, container } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    const header = container.querySelector<HTMLElement>(
      '[data-mol-id="class-schedule-day-header"][data-weekday="1"]',
    )!
    // A generated id (useId), carried by the header and named by its column.
    expect(header.id).not.toBe('')
    const column = container.querySelector<HTMLElement>(
      `[data-mol-id="class-schedule-day-column"][data-weekday="1"]`,
    )!
    expect(column.getAttribute('role')).toBe('group')
    expect(column.getAttribute('aria-labelledby')).toBe(header.id)
    // The label resolves: the group is named "Mon" — the header's text.
    expect(getByRole('group', { name: 'Mon' })).toBe(column)
    expect(header.getAttribute('role')).toBeNull()
  })

  it('renders 7 day columns by default', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    expect(container.querySelectorAll('[data-mol-id="class-schedule-day-column"]')).toHaveLength(7)
  })

  it('renders 5 day columns when showWeekendCols=false', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} showWeekendCols={false} />
      </Wrap>,
    )
    expect(container.querySelectorAll('[data-mol-id="class-schedule-day-column"]')).toHaveLength(5)
  })

  it('renders one hour-row label per visible hour', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} dayHours={[8, 12]} />
      </Wrap>,
    )
    const labels = container.querySelectorAll('[data-mol-id="class-schedule-hour-label"]')
    expect(labels).toHaveLength(4)
    expect(labels[0].textContent).toBe('08:00')
    expect(labels[3].textContent).toBe('11:00')
  })

  it('renders an event tile per provided event', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    const tiles = container.querySelectorAll('[data-mol-id="class-schedule-event"]')
    expect(tiles).toHaveLength(2)
    expect(tiles[0].getAttribute('data-event-id')).toBe('math')
  })

  it('an event tile without onEventClick is static content, not a button', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    const tiles = container.querySelectorAll('[data-mol-id="class-schedule-event"]')
    expect(tiles).toHaveLength(2)
    for (const tile of tiles) {
      expect(tile.tagName).toBe('DIV')
      expect(tile.getAttribute('aria-label')).toBeNull()
    }
    expect(container.querySelectorAll('[data-mol-id="class-schedule-slot"]')).toHaveLength(0)
  })

  it('an event tile with onEventClick is a button named by its content, ending in the time', () => {
    const { container, getByRole } = render(
      <Wrap>
        <ClassSchedule events={[events[0]]} onEventClick={() => {}} />
      </Wrap>,
    )
    const tile = container.querySelector('[data-mol-id="class-schedule-event"]')!
    expect(tile.tagName).toBe('BUTTON')
    expect(tile.getAttribute('aria-label')).toBeNull()
    // The name is the content — it starts with the title and ends with the
    // time run (the former aria-label replaced the content as the name).
    expect(getByRole('button', { name: /^Math.*Mon 09:00 – 10:00$/ })).toBe(tile)
    // The time run is the tile's last child (its `srOnly` class comes from the
    // real ClassMap bond — the conformance goldens pin it).
    const timeRun = tile.lastElementChild as HTMLElement
    expect(timeRun.tagName).toBe('SPAN')
    expect(timeRun.textContent).toBe('Mon 09:00 – 10:00')
  })

  it('renders slot buttons only while onSlotClick is set', () => {
    const onSlotClick = vi.fn()
    const withHandler = render(
      <Wrap>
        <ClassSchedule events={[]} onSlotClick={onSlotClick} dayHours={[9, 11]} />
      </Wrap>,
    )
    expect(
      withHandler.container.querySelectorAll('[data-mol-id="class-schedule-slot"]'),
    ).toHaveLength(2 * 7)
    const withoutHandler = render(
      <Wrap>
        <ClassSchedule events={[]} dayHours={[9, 11]} />
      </Wrap>,
    )
    expect(
      withoutHandler.container.querySelectorAll('[data-mol-id="class-schedule-slot"]'),
    ).toHaveLength(0)
  })

  it('renders title, subtitle, and meta lines on the tile', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} />
      </Wrap>,
    )
    expect(container.querySelector('[data-mol-id="class-schedule-event-title"]')?.textContent).toBe(
      'Math',
    )
    expect(
      container.querySelector('[data-mol-id="class-schedule-event-subtitle"]')?.textContent,
    ).toBe('Room 4B')
    expect(container.querySelector('[data-mol-id="class-schedule-event-meta"]')?.textContent).toBe(
      'Mr. Smith',
    )
  })

  it('draws an accentColor as the inset accent bar (never a border-left) and colors the meta caption', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={[{ ...events[0], accentColor: '#ff0000' }, events[1]]} />
      </Wrap>,
    )
    const tiles = container.querySelectorAll<HTMLElement>('[data-mol-id="class-schedule-event"]')
    const math = Array.from(tiles).find((t) => t.textContent?.includes('Math')) as HTMLElement
    const english = Array.from(tiles).find((t) => t.textContent?.includes('English')) as HTMLElement
    expect(math.className).toContain('accentCard')
    expect(math.style.getPropertyValue('--mol-accent')).toBe('#ff0000')
    expect(math.style.borderLeft).toBe('')
    expect(math.querySelector('[data-mol-id="class-schedule-event-meta"]')?.className).toContain(
      'accentCardLabel',
    )
    // No accentColor: no bar, no variable.
    expect(english.className).not.toContain('accentCard')
    expect(english.style.getPropertyValue('--mol-accent')).toBe('')
  })

  it('fires onEventClick when an event tile is clicked', () => {
    const onEventClick = vi.fn()
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} onEventClick={onEventClick} />
      </Wrap>,
    )
    fireEvent.click(container.querySelector('[data-event-id="math"]')!)
    expect(onEventClick).toHaveBeenCalledTimes(1)
    expect(onEventClick.mock.calls[0][0].id).toBe('math')
  })

  it('fires onSlotClick when an empty grid cell is clicked', () => {
    const onSlotClick = vi.fn()
    const { container } = render(
      <Wrap>
        <ClassSchedule events={[]} onSlotClick={onSlotClick} dayHours={[9, 11]} />
      </Wrap>,
    )
    const slot = container.querySelector(
      '[data-mol-id="class-schedule-slot"][data-weekday="2"][data-start="600"]',
    ) as HTMLElement
    expect(slot).not.toBeNull()
    fireEvent.click(slot)
    expect(onSlotClick).toHaveBeenCalledTimes(1)
    expect(onSlotClick.mock.calls[0][0]).toEqual({ weekday: 2, start: 600 })
  })

  it('clicking a slot does NOT fire onEventClick (and vice versa)', () => {
    const onEventClick = vi.fn()
    const onSlotClick = vi.fn()
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} onEventClick={onEventClick} onSlotClick={onSlotClick} />
      </Wrap>,
    )
    fireEvent.click(container.querySelector('[data-event-id="math"]')!)
    expect(onEventClick).toHaveBeenCalledTimes(1)
    expect(onSlotClick).not.toHaveBeenCalled()

    onEventClick.mockClear()
    onSlotClick.mockClear()
    fireEvent.click(container.querySelectorAll('[data-mol-id="class-schedule-slot"]')[0])
    expect(onSlotClick).toHaveBeenCalledTimes(1)
    expect(onEventClick).not.toHaveBeenCalled()
  })

  it('stacks two overlapping events side-by-side at half width', () => {
    const overlapping: ScheduleEvent[] = [
      { id: 'a', weekday: 1, start: 9 * 60, end: 10 * 60 + 30, title: 'A' },
      { id: 'b', weekday: 1, start: 10 * 60, end: 11 * 60, title: 'B' },
    ]
    const { container } = render(
      <Wrap>
        <ClassSchedule events={overlapping} />
      </Wrap>,
    )
    const tiles = container.querySelectorAll(
      '[data-mol-id="class-schedule-event"]',
    ) as NodeListOf<HTMLElement>
    expect(tiles).toHaveLength(2)
    // Each tile should claim ~50% width via calc(50% - 4px).
    expect(tiles[0].style.width).toContain('50%')
    expect(tiles[1].style.width).toContain('50%')
    // Different left offsets — one starts at 0%, the other at 50%.
    const lefts = [tiles[0].style.left, tiles[1].style.left].sort()
    expect(lefts[0]).toContain('0%')
    expect(lefts[1]).toContain('50%')
  })

  it('positions an event by start/end relative to the visible hour range', () => {
    const single: ScheduleEvent[] = [
      { id: 'mid', weekday: 1, start: 10 * 60, end: 11 * 60, title: 'Mid' },
    ]
    const { container } = render(
      <Wrap>
        <ClassSchedule events={single} dayHours={[9, 13]} cellHeight={60} />
      </Wrap>,
    )
    const tile = container.querySelector('[data-mol-id="class-schedule-event"]') as HTMLElement
    // Hour range = 4h × 60px = 240px total. 10:00 starts at 1h offset = 60px.
    expect(tile.style.top).toBe('60px')
    expect(tile.style.height).toBe('60px')
  })

  it('omits events whose weekday is hidden by showWeekendCols=false', () => {
    const weekend: ScheduleEvent[] = [
      { id: 'sat', weekday: 6, start: 10 * 60, end: 11 * 60, title: 'Sat' },
    ]
    const { container } = render(
      <Wrap>
        <ClassSchedule events={weekend} showWeekendCols={false} />
      </Wrap>,
    )
    expect(container.querySelectorAll('[data-mol-id="class-schedule-event"]')).toHaveLength(0)
  })

  it("renders weekday headers in the provider's active locale, and re-words them on a switch", async () => {
    const provider = createSimpleI18nProvider('en', [{ code: 'de', name: 'Deutsch' }])
    const { container } = render(
      <I18nProvider provider={provider}>
        <ClassSchedule events={events} />
      </I18nProvider>,
    )
    const header = (weekday: number): string | null =>
      container.querySelector(
        `[data-mol-id="class-schedule-day-header"][data-weekday="${weekday}"]`,
      )?.textContent ?? null
    expect(header(1)).toBe('Mon')
    await act(() => provider.setLocale('de'))
    expect(header(1)).toBe('Mo')
  })

  it('an explicit locale prop overrides the active locale', async () => {
    const provider = createSimpleI18nProvider('en', [{ code: 'de', name: 'Deutsch' }])
    const { container } = render(
      <I18nProvider provider={provider}>
        <ClassSchedule events={events} locale="nl" />
      </I18nProvider>,
    )
    const monday = container.querySelector(
      '[data-mol-id="class-schedule-day-header"][data-weekday="1"]',
    )
    expect(monday?.textContent).toBe('ma')
    await act(() => provider.setLocale('de'))
    expect(monday?.textContent).toBe('ma')
  })

  it('renders custom children and merges className', () => {
    const { container } = render(
      <Wrap>
        <ClassSchedule events={events} className="custom-schedule">
          <div data-child="legend">Legend</div>
        </ClassSchedule>
      </Wrap>,
    )
    const root = container.querySelector('[data-mol-id="class-schedule"]')
    expect(root?.getAttribute('class')).toContain('custom-schedule')
    expect(container.querySelector('[data-child="legend"]')?.textContent).toBe('Legend')
  })
})
