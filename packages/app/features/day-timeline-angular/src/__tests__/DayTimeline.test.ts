// @vitest-environment jsdom
/**
 * Unit tests of `DayTimeline` — the port of
 * `@molecule/app-day-timeline-react`'s own suite. The React suite renders the
 * component with mocked UI dependencies and asserts the markup; this port
 * mounts the same mocked tree through Angular's real renderer (the same
 * `createApplication` + JIT host approach the conformance kit's Angular
 * adapter uses) and asserts the same markup.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The ClassMap stub hands back `cm-` and the member's own name, a token no styling library gives.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => ({
    cn: (...args: unknown[]) => args.flat().filter(Boolean).join(' '),
    textSize: () => 'cm-textSize',
    fontWeight: () => 'cm-fontWeight',
    accentCard: () => 'cm-accentCard',
    accentCardLabel: () => 'cm-accentCardLabel',
    textMuted: 'cm-textMuted',
    borderL: 'cm-borderL',
    bgBorder: 'cm-bgBorder',
    surfaceSecondary: 'cm-surfaceSecondary',
  }),
}))

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_key: string, values?: Record<string, unknown>, opts?: { defaultValue?: string }) => {
      let s = opts?.defaultValue ?? _key
      if (values) {
        for (const [k, v] of Object.entries(values)) {
          s = s.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return s
    },
  }),
}))

const { DayTimeline, formatHour } = await import('../day-timeline.component.js')

/** A mounted spec host: its DOM, a props setter, and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts the component through a JIT host template, written exactly the way
 * an Angular app would write it.
 *
 * @param props - The props object the template reads as `p['name']`.
 * @param [content] - Markup written between the host element's tags (its `children`).
 * @returns The mounted host.
 */
async function mount(props: Record<string, unknown>, content = ''): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: [DayTimeline as Type<unknown>],
    changeDetection: ChangeDetectionStrategy.Eager,
    // prettier-ignore
    template: `<div mol-day-timeline [events]="p['events']" [startHour]="p['startHour']" [endHour]="p['endHour']" [pxPerHour]="p['pxPerHour']" [showAxisLabels]="p['showAxisLabels']" [dataMolId]="p['dataMolId']" [className]="p['className']">${content}</div>`,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  return {
    host,
    setProps: async (next: Record<string, unknown>) => {
      ref.instance.p = { ...ref.instance.p, ...next }
      ref.changeDetectorRef.markForCheck()
      appRef.tick()
    },
    destroy: async () => {
      appRef.destroy()
      host.remove()
    },
  }
}

/** The component element (`div[mol-day-timeline]`), which is React's root. */
const rootEl = (host: HTMLElement): HTMLElement => {
  const el = host.querySelector('[mol-day-timeline]')
  if (!el) throw new Error('no DayTimeline host rendered')
  return el as HTMLElement
}

const mounted: Mounted[] = []

const render = async (props: Record<string, unknown> = {}, content = ''): Promise<Mounted> => {
  const m = await mount(props, content)
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
})

describe('formatHour', () => {
  it('formats whole hours with AM/PM', () => {
    expect(formatHour(0)).toBe('12 AM')
    expect(formatHour(9)).toBe('9 AM')
    expect(formatHour(12)).toBe('12 PM')
    expect(formatHour(15)).toBe('3 PM')
    expect(formatHour(23)).toBe('11 PM')
  })

  it('formats half-hours with minutes', () => {
    expect(formatHour(9.5)).toBe('9:30 AM')
    expect(formatHour(13.25)).toBe('1:15 PM')
  })

  it('handles non-finite, negative, and boundary fractional hours cleanly', () => {
    expect(formatHour(Number.NaN)).toBe('')
    expect(formatHour(Number.POSITIVE_INFINITY)).toBe('')
    expect(formatHour(-1)).toBe('12 AM')
    expect(formatHour(9.999)).toBe('10 AM')
    expect(formatHour(24)).toBe('12 PM')
  })
})

describe('<DayTimeline>', () => {
  it('renders no events when given an empty list', async () => {
    const m = await render({ events: [] })
    expect(m.host.querySelectorAll('[data-event-id]')).toHaveLength(0)
  })

  it('renders one card per event with stable data-event-id', async () => {
    const m = await render({
      events: [
        { id: 'a', title: 'Stand-up', startHour: 9, endHour: 9.5 },
        { id: 'b', title: 'Lunch', startHour: 12, endHour: 13 },
      ],
    })
    expect(m.host.querySelectorAll('[data-event-id]')).toHaveLength(2)
    expect(m.host.querySelector('[data-event-id="a"]')).not.toBeNull()
    expect(m.host.querySelector('[data-event-id="b"]')).not.toBeNull()
  })

  it('positions events vertically by startHour', async () => {
    const m = await render({
      startHour: 0,
      endHour: 24,
      pxPerHour: 60,
      events: [
        { id: 'morning', title: 'Morning', startHour: 9, endHour: 10 },
        { id: 'evening', title: 'Evening', startHour: 18, endHour: 19 },
      ],
    })
    const morning = m.host.querySelector('[data-event-id="morning"]') as HTMLElement
    const evening = m.host.querySelector('[data-event-id="evening"]') as HTMLElement
    expect(morning.style.top).toBe('540px') // 9 * 60
    expect(evening.style.top).toBe('1080px') // 18 * 60
  })

  it('sizes events by duration × pxPerHour', async () => {
    const m = await render({
      pxPerHour: 50,
      events: [{ id: 'block', title: 'Block', startHour: 10, endHour: 12 }],
    })
    const block = m.host.querySelector('[data-event-id="block"]') as HTMLElement
    expect(block.style.height).toBe('100px') // 2h * 50
  })

  it('renders an axis tick per hour in the visible window', async () => {
    const m = await render({ startHour: 9, endHour: 12, events: [] })
    expect(m.host.querySelectorAll('[data-axis-tick]')).toHaveLength(3)
    // Neutral surfaces come from the theme: muted tick text, a theme-border
    // gridline, and the rail divider only while the axis shows.
    const tick = m.host.querySelector('[data-axis-tick]') as HTMLElement
    expect(tick.className).toContain('cm-textMuted')
    const rail = m.host.querySelector('[data-mol-id="day-timeline-rail"]') as HTMLElement
    expect(rail.className).toContain('cm-borderL')
    const gridline = rail.querySelector('[aria-hidden]') as HTMLElement
    expect(gridline.className).toContain('cm-bgBorder')
  })

  it('hides axis labels when showAxisLabels=false', async () => {
    const m = await render({ showAxisLabels: false, startHour: 9, endHour: 12, events: [] })
    expect(m.host.querySelectorAll('[data-axis-tick]')).toHaveLength(0)
    // No axis, no rail divider.
    const rail = m.host.querySelector('[data-mol-id="day-timeline-rail"]') as HTMLElement
    expect(rail.className).not.toContain('cm-borderL')
  })

  it('honors the startHour/endHour viewport when positioning events', async () => {
    const m = await render({
      startHour: 6,
      endHour: 20,
      pxPerHour: 60,
      events: [{ id: 'noon', title: 'Noon', startHour: 12, endHour: 13 }],
    })
    const noon = m.host.querySelector('[data-event-id="noon"]') as HTMLElement
    // (12 - 6) * 60 = 360
    expect(noon.style.top).toBe('360px')
  })

  it('forwards the click of the card button, leaving Enter/Space to the native button', async () => {
    const onClick = vi.fn()
    const m = await render({
      events: [{ id: 'tap', title: 'Tap me', startHour: 10, endHour: 11, onClick }],
    })
    const action = m.host.querySelector('[data-mol-id="day-timeline-event-action"]') as HTMLElement
    expect(action.tagName).toBe('BUTTON')
    expect((action as HTMLButtonElement).type).toBe('button')
    action.click()
    expect(onClick).toHaveBeenCalledTimes(1)
    // A native button turns Enter / Space into that click itself, so the event has
    // no key handler; jsdom does not synthesize that click.
    action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    action.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('exposes clickable events as real buttons with an accessible name', async () => {
    const m = await render({
      events: [{ id: 'flight', title: 'Flight', startHour: 13, endHour: 16, onClick: () => {} }],
    })
    const button = rootEl(m.host).querySelector('button') as HTMLButtonElement
    expect(button.getAttribute('aria-label')).toBe('Flight from 1 PM to 4 PM')
  })

  it('keeps non-clickable events inert: no button, no focusable control', async () => {
    const m = await render({
      events: [{ id: 'fixed', title: 'Fixed', startHour: 8, endHour: 9 }],
    })
    const card = m.host.querySelector('[data-event-id="fixed"]') as HTMLElement
    expect(card.querySelector('button')).toBeNull()
    expect(card.querySelector('[role="button"]')).toBeNull()
    expect(card.getAttribute('tabindex')).toBeNull()
    // The card still paints its content.
    expect(card.textContent).toContain('Fixed')
  })

  it('paints a per-event accent color as the inset accent bar, never a border-left', async () => {
    const m = await render({
      events: [
        {
          id: 'red',
          title: 'Red',
          subtitle: 'Room 4',
          startHour: 9,
          endHour: 10,
          accentColor: '#ff0000',
        },
        { id: 'plain', title: 'Plain', startHour: 11, endHour: 12 },
      ],
    })
    const red = m.host.querySelector('[data-event-id="red"]') as HTMLElement
    expect(red.className).toContain('cm-accentCard')
    expect(red.className).toContain('cm-surfaceSecondary')
    expect(red.style.getPropertyValue('--mol-accent')).toBe('#ff0000')
    expect(red.style.borderLeft).toBe('')
    // The caption takes the bar's color through the label recipe.
    expect(red.querySelector('.cm-accentCardLabel')?.textContent).toBe('Room 4')
    // Without an accent color the bar is the brand primary: the recipe's
    // primary tone, and no data color is set.
    const plain = m.host.querySelector('[data-event-id="plain"]') as HTMLElement
    expect(plain.style.getPropertyValue('--mol-accent')).toBe('')
    expect(plain.className).toContain('cm-accentCard')
    expect(plain.className).toContain('cm-surfaceSecondary')
  })

  it('translates the event aria-label with title and times', async () => {
    const m = await render({
      events: [{ id: 'a', title: 'Flight', startHour: 13, endHour: 16 }],
    })
    const ev = m.host.querySelector('[data-event-id="a"]') as HTMLElement
    expect(ev.getAttribute('aria-label')).toBe('Flight from 1 PM to 4 PM')
  })

  it('forwards dataMolId for agent automation', async () => {
    const m = await render({ dataMolId: 'trip-day-1', events: [] })
    expect(rootEl(m.host).getAttribute('data-mol-id')).toBe('trip-day-1')
  })

  it('exposes role="list" and "listitem" for accessibility', async () => {
    const m = await render({
      events: [{ id: 'a', title: 'A', startHour: 9, endHour: 10 }],
    })
    expect(rootEl(m.host).getAttribute('role')).toBe('list')
    expect(m.host.querySelectorAll('[role="listitem"]')).toHaveLength(1)
  })

  it('renders children inside the list root, after the event rail', async () => {
    const m = await render(
      { events: [{ id: 'a', title: 'A', startHour: 9, endHour: 10 }] },
      '<span data-child="legend">Legend</span>',
    )
    const root = rootEl(m.host)
    const child = m.host.querySelector('[data-child="legend"]') as HTMLElement
    expect(child.textContent).toBe('Legend')
    // A direct child of the root, right after the rail: nothing wraps it.
    expect(child.parentElement).toBe(root)
    expect(child.previousElementSibling).toBe(
      root.querySelector('[data-mol-id="day-timeline-rail"]'),
    )
    expect(root.lastElementChild).toBe(child)
  })

  it('adds no node when children are omitted', async () => {
    const plain = await render({ events: [] })
    const withChild = await render({ events: [] }, '<span data-child="legend">Legend</span>')
    // Take the child away again: what is left is exactly a render without
    // children (no wrapper, no placeholder).
    withChild.host.querySelector('[data-child="legend"]')?.remove()
    expect(rootEl(withChild.host).innerHTML).toBe(rootEl(plain.host).innerHTML)
  })

  it('merges className onto the list root', async () => {
    const m = await render({ events: [], className: 'dt-extra' })
    expect(rootEl(m.host).className.split(/\s+/)).toContain('dt-extra')
  })
})
