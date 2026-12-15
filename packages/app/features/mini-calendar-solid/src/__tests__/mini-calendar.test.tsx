// @vitest-environment jsdom
/**
 * Unit tests for the Solid `MiniCalendar` — a port of
 * `@molecule/app-mini-calendar-react/src/__tests__/mini-calendar.test.tsx`:
 * the same test names and the same assertions, rendered with Solid in jsdom.
 *
 * The real `@molecule/app-ui-solid` Button renders against the mocked ClassMap,
 * so the markup carries the same observable contract the React suite's Button
 * mock produces (a `<button>` with the aria-label React passes).
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `textSize`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { MiniCalendar } from '../MiniCalendar.jsx'
import type { MiniCalendarProps } from '../types.js'

// Translations the bonded i18n provider would supply: each key maps to a marked string, so a
// default that bypassed t() would show up as plain English.
vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => `«${key}»` }),
  useLocale: () => () => 'en-US',
}))

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

// Pin the visible month to March 2026 for deterministic grid output.
const march2026 = new Date(2026, 2, 15)

/** Mounts a calendar through Solid's browser renderer and returns its markup. */
function mount(props: MiniCalendarProps): string {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render((): JSX.Element => <MiniCalendar {...props} />, container))
  return container.innerHTML
}

describe('MiniCalendar', () => {
  it('renders children after the day grid and merges className on the calendar', () => {
    const markup = mount({
      month: march2026,
      className: 'training-calendar',
      children: <small>Training days</small>,
    })
    const root = new DOMParser().parseFromString(markup, 'text/html').body.firstElementChild
    expect(root?.className).toBe('stack training-calendar')
    expect(root?.querySelector(':scope > div + small')?.textContent).toBe('Training days')
  })

  it('renders the visible month name in the header', () => {
    const markup = mount({ month: march2026, locale: 'en-US' })
    expect(markup).toContain('March 2026')
  })

  it('renders previous/next month navigation buttons', () => {
    const markup = mount({ month: march2026 })
    expect(markup.match(/<button[^>]*aria-label="[^"]+"/g) ?? []).toHaveLength(2)
  })

  it('takes the previous-month button aria-label through i18n by default', () => {
    const markup = mount({ month: march2026 })
    expect(markup).toContain('aria-label="«miniCalendar.aria.previousMonth»"')
  })

  it('takes the next-month button aria-label through i18n by default', () => {
    const markup = mount({ month: march2026 })
    expect(markup).toContain('aria-label="«miniCalendar.aria.nextMonth»"')
  })

  it('renders a 6×7 day grid (42 day buttons)', () => {
    const markup = mount({ month: march2026 })
    expect(markup.match(/<button(?![^>]*aria-label=)/g) ?? []).toHaveLength(42)
  })

  it('marks the selected day with aria-current="date"', () => {
    const markup = mount({ month: march2026, selected: new Date(2026, 2, 10) })
    expect(markup.match(/aria-current="date"/g) ?? []).toHaveLength(1)
  })

  it('disables days rejected by the isDisabled predicate', () => {
    const markup = mount({
      month: march2026,
      isDisabled: (d) => d.getDate() === 10 && d.getMonth() === 2,
    })
    expect(markup).toMatch(/<button[^>]*disabled/)
  })

  it('forwards className', () => {
    const markup = mount({ month: march2026, className: 'mc-cls' })
    expect(markup).toContain('mc-cls')
  })

  it('falls back cleanly when given an invalid Date', () => {
    const markup = mount({
      month: new Date('invalid'),
      selected: new Date('invalid'),
      locale: 'en-US',
    })
    expect(markup.match(/<button(?![^>]*aria-label=)/g) ?? []).toHaveLength(42)
  })
})
