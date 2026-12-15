import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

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

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    ['aria-label']: ariaLabel,
  }: {
    children?: ReactNode
    'aria-label'?: string
  }) => createElement('button', { 'data-button': '', 'aria-label': ariaLabel }, children),
}))

// Translations the bonded i18n provider would supply: each key maps to a marked string, so a
// default that bypassed t() would show up as plain English.
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => `«${key}»` }),
  useLocale: () => 'en-US',
}))

const { MiniCalendar } = await import('../MiniCalendar.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

// Pin the visible month to March 2026 for deterministic grid output.
const march2026 = new Date(2026, 2, 15)

describe('MiniCalendar', () => {
  it('renders children after the day grid and merges className on the calendar', () => {
    const markup = html(
      createElement(
        MiniCalendar,
        { month: march2026, className: 'training-calendar' },
        createElement('small', null, 'Training days'),
      ),
    )
    expect(markup).toContain('<div class="stack training-calendar">')
    expect(markup).toContain('</button></div><small>Training days</small></div>')
  })

  it('renders the visible month name in the header', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026, locale: 'en-US' }))
    expect(markup).toContain('March 2026')
  })

  it('renders previous/next month navigation buttons', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026 }))
    expect(markup.match(/<button[^>]*aria-label="[^"]+"/g) ?? []).toHaveLength(2)
  })

  it('takes the previous-month button aria-label through i18n by default', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026 }))
    expect(markup).toContain('aria-label="«miniCalendar.aria.previousMonth»"')
  })

  it('takes the next-month button aria-label through i18n by default', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026 }))
    expect(markup).toContain('aria-label="«miniCalendar.aria.nextMonth»"')
  })

  it('renders a 6×7 day grid (42 day buttons)', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026 }))
    expect(markup.match(/<button(?![^>]*aria-label=)/g) ?? []).toHaveLength(42)
  })

  it('marks the selected day with aria-current="date"', () => {
    const markup = html(
      createElement(MiniCalendar, { month: march2026, selected: new Date(2026, 2, 10) }),
    )
    expect(markup.match(/aria-current="date"/g) ?? []).toHaveLength(1)
  })

  it('disables days rejected by the isDisabled predicate', () => {
    const markup = html(
      createElement(MiniCalendar, {
        month: march2026,
        isDisabled: (d) => d.getDate() === 10 && d.getMonth() === 2,
      }),
    )
    expect(markup).toMatch(/<button[^>]*disabled/)
  })

  it('forwards className', () => {
    const markup = html(createElement(MiniCalendar, { month: march2026, className: 'mc-cls' }))
    expect(markup).toContain('mc-cls')
  })

  it('falls back cleanly when given an invalid Date', () => {
    const markup = html(
      createElement(MiniCalendar, {
        month: new Date('invalid'),
        selected: new Date('invalid'),
        locale: 'en-US',
      }),
    )
    expect(markup.match(/<button(?![^>]*aria-label=)/g) ?? []).toHaveLength(42)
  })
})
