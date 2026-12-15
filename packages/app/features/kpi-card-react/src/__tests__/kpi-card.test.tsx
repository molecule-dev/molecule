import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

// --- bond mocks --------------------------------------------------------------
// `getClassMap()` → a Proxy where `cn(...)` joins truthy strings and every other
// access (method or token) yields a `cm-` prefixed token (e.g. `cm-kpiCardAccentLeft`),
// so emitted classNames are inspectable without a wired ClassMap bond: the prefix
// keeps a member whose name is also a class (`cm-uppercase`) apart from it, and the
// set records every token handed out. `fontWeight` names its argument
// (`cm-fontWeight-extrabold`), so the emphasis assertion can only match when the
// code calls `cm.fontWeight('extrabold')`.
const given = vi.hoisted(() => new Set<string>())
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
        if (prop === 'fontWeight') {
          return (w: string) => {
            const token = `cm-fontWeight-${w}`
            given.add(token)
            return token
          }
        }
        const token = `cm-${String(prop)}`
        given.add(token)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// `<Card>` → a plain <div> that forwards className + data-mol-id + children, so
// KpiCard's wrapper is assertable.
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Card: ({
    children,
    className,
    'data-mol-id': dataMolId,
  }: {
    children?: ReactNode
    className?: string
    'data-mol-id'?: string
  }) => createElement('div', { className, 'data-mol-id': dataMolId, 'data-card': '' }, children),
}))

const { KpiCard } = await import('../KpiCard.js')
const { KpiCardTrend } = await import('../KpiCardTrend.js')
const { KpiCardGrid } = await import('../KpiCardGrid.js')
const { KpiCardHeader, KpiCardTitle, KpiCardValue } = await import('../index.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)

describe('KpiCardTrend', () => {
  it('renders children after the trend delta', () => {
    const markup = html(
      createElement(KpiCardTrend, {
        delta: 0,
        className: 'custom-trend',
        dataMolId: 'trend',
        children: createElement('strong', null, 'Unchanged'),
      }),
    )
    expect(markup).toContain('custom-trend')
    expect(markup).toContain('data-mol-id="trend"')
    expect(markup).toContain('0%</span><strong>Unchanged</strong>')
  })

  it('derives "up" (▲) from a positive delta', () => {
    expect(html(createElement(KpiCardTrend, { delta: 12.3 }))).toContain('▲')
  })

  it('derives "down" (▼) from a negative delta', () => {
    expect(html(createElement(KpiCardTrend, { delta: -4 }))).toContain('▼')
  })

  it('derives "flat" (–) from a zero delta', () => {
    expect(html(createElement(KpiCardTrend, { delta: 0 }))).toContain('–')
  })

  it('honours an explicit direction over the delta sign', () => {
    // positive delta but forced down
    expect(html(createElement(KpiCardTrend, { delta: 9, direction: 'down' }))).toContain('▼')
  })

  it('renders the absolute value of the delta', () => {
    expect(html(createElement(KpiCardTrend, { delta: -7.5 }))).toContain('7.5')
    expect(html(createElement(KpiCardTrend, { delta: -7.5 }))).not.toContain('-7.5')
  })

  it('defaults the suffix to "%"', () => {
    expect(html(createElement(KpiCardTrend, { delta: 3 }))).toContain('3%')
  })

  it('honours a custom suffix', () => {
    expect(html(createElement(KpiCardTrend, { delta: 3, suffix: 'pts' }))).toContain('3pts')
  })

  it('marks the arrow glyph aria-hidden', () => {
    const markup = html(createElement(KpiCardTrend, { delta: 1 }))
    expect(markup).toMatch(/<span aria-hidden="true">▲<\/span>/)
  })

  it('forwards className onto the wrapper', () => {
    expect(html(createElement(KpiCardTrend, { delta: 1, className: 'trend-cls' }))).toContain(
      'trend-cls',
    )
  })
})

describe('KpiCardGrid', () => {
  it('renders its children', () => {
    const markup = html(createElement(KpiCardGrid, null, createElement('span', null, 'card-a')))
    expect(markup).toContain('card-a')
  })

  it('renders a single <div> wrapper', () => {
    const markup = html(createElement(KpiCardGrid, null, 'x'))
    expect(markup.startsWith('<div')).toBe(true)
  })

  it('forwards className', () => {
    expect(html(createElement(KpiCardGrid, { className: 'grid-cls', children: 'x' }))).toContain(
      'grid-cls',
    )
  })

  it('accepts custom columns + gap without throwing', () => {
    expect(() =>
      html(createElement(KpiCardGrid, { columns: 6, gap: 'lg', children: 'x' })),
    ).not.toThrow()
  })
})

describe('KpiCard', () => {
  it('renders compound children directly inside the card', () => {
    const markup = html(
      createElement(
        KpiCard,
        { className: 'custom-card' },
        createElement(
          KpiCardHeader,
          { className: 'custom-header', dataMolId: 'header' },
          createElement(KpiCardTitle, { upperLabel: true }, 'Active users'),
        ),
        createElement(KpiCardValue, { emphasizeValue: true }, '0'),
      ),
    )
    expect(markup).toContain('custom-card')
    expect(markup).toContain('custom-header')
    expect(markup).toContain('data-mol-id="header"')
    expect(markup).toContain('cm-fontWeight-extrabold')
    expect(markup).toContain('>Active users</span>')
    expect(markup).toContain('>0</div>')
    expect(markup).not.toContain('cm-stack')
  })

  it('renders children alongside legacy card content', () => {
    const markup = html(
      createElement(KpiCard, {
        title: 'Active users',
        value: 0,
        children: createElement('em', null, 'Estimated'),
      }),
    )
    expect(markup).toContain('>Active users</span>')
    expect(markup).toContain('>0</div>')
    expect(markup).toContain('</div><em>Estimated</em>')
  })

  it('renders title and value', () => {
    const markup = html(createElement(KpiCard, { title: 'Revenue', value: '$1,200' }))
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$1,200')
  })

  it('renders subtitle when provided', () => {
    const markup = html(
      createElement(KpiCard, { title: 'T', value: 'V', subtitle: 'vs last week' }),
    )
    expect(markup).toContain('vs last week')
  })

  it('omits the trend/subtitle row entirely when neither is given', () => {
    // the only spans should be inside the title row + value — no third row
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V' }))
    expect(markup).not.toContain('vs last week')
  })

  it('renders icon, trend, and action slots', () => {
    const markup = html(
      createElement(KpiCard, {
        title: 'T',
        value: 'V',
        icon: createElement('i', { 'data-slot': 'icon' }),
        trend: createElement('span', { 'data-slot': 'trend' }, 'up'),
        action: createElement('button', { 'data-slot': 'action' }, '...'),
      }),
    )
    expect(markup).toContain('data-slot="icon"')
    expect(markup).toContain('data-slot="trend"')
    expect(markup).toContain('data-slot="action"')
  })

  it('emits a left-edge accent class when accentSide="left"', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V', accentSide: 'left' }))
    expect(markup).toContain('cm-kpiCardAccentLeft')
    expect(markup).toContain('cm-kpiCardAccentColor')
  })

  it('emits a top-edge accent class when accentSide="top"', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V', accentSide: 'top' }))
    expect(markup).toContain('cm-kpiCardAccentTop')
  })

  it('emits no accent class by default (accentSide="none")', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V' }))
    expect(markup).not.toContain('cm-kpiCardAccentLeft')
    expect(markup).not.toContain('cm-kpiCardAccentTop')
  })

  it('honours a custom accentColor', () => {
    // A caller-supplied accent class, under an invented token so the test never
    // writes a styling library's class: the card must forward it verbatim.
    const markup = html(
      createElement(KpiCard, {
        title: 'T',
        value: 'V',
        accentSide: 'left',
        accentColor: 'kpi-accent-tone',
      }),
    )
    expect(markup).toContain('kpi-accent-tone')
  })

  it('applies the hover-lift class when hoverLift is true', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V', hoverLift: true }))
    expect(markup).toContain('cm-kpiCardHoverLift')
  })

  it('omits the hover-lift class by default', () => {
    expect(html(createElement(KpiCard, { title: 'T', value: 'V' }))).not.toContain(
      'cm-kpiCardHoverLift',
    )
  })

  it('forwards data-mol-id and className onto the Card', () => {
    const markup = html(
      createElement(KpiCard, {
        title: 'T',
        value: 'V',
        dataMolId: 'kpi-revenue',
        className: 'card-cls',
      }),
    )
    expect(markup).toContain('data-mol-id="kpi-revenue"')
    expect(markup).toContain('card-cls')
  })

  it('emits the uppercase-label styling when upperLabel is true', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V', upperLabel: true }))
    expect(markup).toContain('cm-kpiCardTitleUppercase')
  })

  it('emits the extrabold weight for the value when emphasizeValue is true', () => {
    const markup = html(createElement(KpiCard, { title: 'T', value: 'V', emphasizeValue: true }))
    expect(markup).toContain('cm-fontWeight-extrabold')
  })
})
