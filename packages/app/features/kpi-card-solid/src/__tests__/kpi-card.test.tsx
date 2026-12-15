// @vitest-environment jsdom
/**
 * Unit tests for the Solid KPI card primitives — a port of
 * `@molecule/app-kpi-card-react/src/__tests__/kpi-card.test.tsx`: the same
 * behavioral assertions, rendered with Solid in jsdom and asserted on the
 * markup the components produce.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy giving each accessed member a `cm-` prefixed token (e.g.
// `cm-kpiCardAccentLeft`), so tests can assert which cm.* class was applied
// without a real bond — the same mock the React tests use. The prefix keeps a
// member whose name is also a class apart from it, and the set records every
// token handed out. `fontWeight` names its argument (`cm-fontWeight-extrabold`),
// so the emphasis assertion can only match when the code calls
// `cm.fontWeight('extrabold')`.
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

const { KpiCard } = await import('../KpiCard.jsx')
const { KpiCardGrid } = await import('../KpiCardGrid.jsx')
const { KpiCardTrend } = await import('../KpiCardTrend.jsx')
const { KpiCardHeader, KpiCardTitle, KpiCardValue } = await import('../index.js')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/**
 * Renders one component with Solid's browser renderer and disposes it afterwards.
 *
 * @param view - The view to render.
 * @returns The container the view rendered into.
 */
const mount = (view: () => JSX.Element): HTMLElement => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('KpiCardTrend', () => {
  it('renders children after the trend delta', () => {
    const root = mount(() => (
      <KpiCardTrend delta={0} className="custom-trend" dataMolId="trend">
        Unchanged
      </KpiCardTrend>
    )).querySelector('[data-mol-id="trend"]')
    expect(root?.classList.contains('custom-trend')).toBe(true)
    expect(root?.textContent).toBe('–0%Unchanged')
    expect(root?.lastChild?.textContent).toBe('Unchanged')
  })

  it('derives "up" (▲) from a positive delta', () => {
    expect(mount(() => <KpiCardTrend delta={12.3} />).innerHTML).toContain('▲')
  })

  it('derives "down" (▼) from a negative delta', () => {
    expect(mount(() => <KpiCardTrend delta={-4} />).innerHTML).toContain('▼')
  })

  it('derives "flat" (–) from a zero delta', () => {
    expect(mount(() => <KpiCardTrend delta={0} />).innerHTML).toContain('–')
  })

  it('honours an explicit direction over the delta sign', () => {
    // positive delta but forced down
    expect(mount(() => <KpiCardTrend delta={9} direction="down" />).innerHTML).toContain('▼')
  })

  it('renders the absolute value of the delta', () => {
    expect(mount(() => <KpiCardTrend delta={-7.5} />).innerHTML).toContain('7.5')
    expect(mount(() => <KpiCardTrend delta={-7.5} />).innerHTML).not.toContain('-7.5')
  })

  it('defaults the suffix to "%"', () => {
    expect(mount(() => <KpiCardTrend delta={3} />).innerHTML).toContain('3%')
  })

  it('honours a custom suffix', () => {
    expect(mount(() => <KpiCardTrend delta={3} suffix="pts" />).innerHTML).toContain('3pts')
  })

  it('marks the arrow glyph aria-hidden', () => {
    const markup = mount(() => <KpiCardTrend delta={1} />).innerHTML
    expect(markup).toMatch(/<span aria-hidden="true">▲<\/span>/)
  })

  it('forwards className onto the wrapper', () => {
    expect(mount(() => <KpiCardTrend delta={1} className="trend-cls" />).innerHTML).toContain(
      'trend-cls',
    )
  })
})

describe('KpiCardGrid', () => {
  it('renders its children', () => {
    const markup = mount(() => (
      <KpiCardGrid>
        <span>card-a</span>
      </KpiCardGrid>
    )).innerHTML
    expect(markup).toContain('card-a')
  })

  it('renders a single <div> wrapper', () => {
    const markup = mount(() => <KpiCardGrid>x</KpiCardGrid>).innerHTML
    expect(markup.startsWith('<div')).toBe(true)
  })

  it('forwards className', () => {
    expect(mount(() => <KpiCardGrid className="grid-cls">x</KpiCardGrid>).innerHTML).toContain(
      'grid-cls',
    )
  })

  it('accepts custom columns + gap without throwing', () => {
    expect(() =>
      mount(() => (
        <KpiCardGrid columns={6} gap="lg">
          x
        </KpiCardGrid>
      )),
    ).not.toThrow()
  })
})

describe('KpiCard', () => {
  it('renders compound children directly inside the card', () => {
    const root = mount(() => (
      <KpiCard className="custom-card">
        <KpiCardHeader dataMolId="header" className="custom-header">
          <KpiCardTitle upperLabel>Active users</KpiCardTitle>
        </KpiCardHeader>
        <KpiCardValue emphasizeValue>0</KpiCardValue>
      </KpiCard>
    )).querySelector('.custom-card')
    expect(root?.children).toHaveLength(2)
    expect(root?.firstElementChild?.getAttribute('data-mol-id')).toBe('header')
    expect(root?.firstElementChild?.classList.contains('custom-header')).toBe(true)
    expect(root?.firstElementChild?.textContent).toBe('Active users')
    expect(root?.lastElementChild?.classList.contains('cm-fontWeight-extrabold')).toBe(true)
    expect(root?.lastElementChild?.textContent).toBe('0')
  })

  it('renders children alongside legacy card content', () => {
    const root = mount(() => (
      <KpiCard title="Active users" value={0}>
        Estimated
      </KpiCard>
    )).firstElementChild
    expect(root?.firstElementChild?.textContent).toBe('Active users0')
    expect(root?.textContent).toBe('Active users0Estimated')
  })

  it('renders title and value', () => {
    const markup = mount(() => <KpiCard title="Revenue" value="$1,200" />).innerHTML
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$1,200')
  })

  it('renders subtitle when provided', () => {
    const markup = mount(() => <KpiCard title="T" value="V" subtitle="vs last week" />).innerHTML
    expect(markup).toContain('vs last week')
  })

  it('omits the trend/subtitle row entirely when neither is given', () => {
    // the only spans should be inside the title row + value — no third row
    const markup = mount(() => <KpiCard title="T" value="V" />).innerHTML
    expect(markup).not.toContain('vs last week')
  })

  it('renders icon, trend, and action slots', () => {
    const markup = mount(() => (
      <KpiCard
        title="T"
        value="V"
        icon={<i data-slot="icon" />}
        trend={<span data-slot="trend">up</span>}
        action={<button data-slot="action">...</button>}
      />
    )).innerHTML
    expect(markup).toContain('data-slot="icon"')
    expect(markup).toContain('data-slot="trend"')
    expect(markup).toContain('data-slot="action"')
  })

  it('emits a left-edge accent class when accentSide="left"', () => {
    const markup = mount(() => <KpiCard title="T" value="V" accentSide="left" />).innerHTML
    expect(markup).toContain('cm-kpiCardAccentLeft')
    expect(markup).toContain('cm-kpiCardAccentColor')
  })

  it('emits a top-edge accent class when accentSide="top"', () => {
    const markup = mount(() => <KpiCard title="T" value="V" accentSide="top" />).innerHTML
    expect(markup).toContain('cm-kpiCardAccentTop')
  })

  it('emits no accent class by default (accentSide="none")', () => {
    const markup = mount(() => <KpiCard title="T" value="V" />).innerHTML
    expect(markup).not.toContain('cm-kpiCardAccentLeft')
    expect(markup).not.toContain('cm-kpiCardAccentTop')
  })

  it('honours a custom accentColor', () => {
    // A caller-supplied accent class, under an invented token so the test never
    // writes a styling library's class: the card must forward it verbatim.
    const markup = mount(() => (
      <KpiCard title="T" value="V" accentSide="left" accentColor="kpi-accent-tone" />
    )).innerHTML
    expect(markup).toContain('kpi-accent-tone')
  })

  it('applies the hover-lift class when hoverLift is true', () => {
    const markup = mount(() => <KpiCard title="T" value="V" hoverLift />).innerHTML
    expect(markup).toContain('cm-kpiCardHoverLift')
  })

  it('omits the hover-lift class by default', () => {
    expect(mount(() => <KpiCard title="T" value="V" />).innerHTML).not.toContain(
      'cm-kpiCardHoverLift',
    )
  })

  it('forwards data-mol-id and className onto the Card', () => {
    const markup = mount(() => (
      <KpiCard title="T" value="V" dataMolId="kpi-revenue" className="card-cls" />
    )).innerHTML
    expect(markup).toContain('data-mol-id="kpi-revenue"')
    expect(markup).toContain('card-cls')
  })

  it('emits the uppercase-label styling when upperLabel is true', () => {
    const markup = mount(() => <KpiCard title="T" value="V" upperLabel />).innerHTML
    expect(markup).toContain('cm-kpiCardTitleUppercase')
  })

  it('emits the extrabold weight for the value when emphasizeValue is true', () => {
    const markup = mount(() => <KpiCard title="T" value="V" emphasizeValue />).innerHTML
    expect(markup).toContain('cm-fontWeight-extrabold')
  })
})
