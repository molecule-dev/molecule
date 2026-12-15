// @vitest-environment jsdom
/**
 * Unit tests for the Vue KPI card primitives — a port of
 * `@molecule/app-kpi-card-react/src/__tests__/kpi-card.test.tsx`: the same
 * behavioral assertions, rendered with Vue in jsdom and asserted on the markup
 * the components produce.
 *
 * @module
 */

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

import { type Component, createApp, defineComponent, h, type VNodeChild } from 'vue'

import { KpiCard } from '../KpiCard.js'
import { KpiCardGrid } from '../KpiCardGrid.js'
import { KpiCardHeader, KpiCardTitle, KpiCardValue } from '../KpiCardParts.js'
import { KpiCardTrend } from '../KpiCardTrend.js'

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Renders one component and returns the markup it produced.
 *
 * @param component - The component to mount.
 * @param props - Its props.
 * @param slots - Its slots.
 * @returns The component's markup.
 */
const html = (
  component: Component,
  props: Record<string, unknown> = {},
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('KpiCardTrend', () => {
  it('renders children after the trend delta', () => {
    const markup = html(
      KpiCardTrend,
      { delta: 0, className: 'custom-trend', dataMolId: 'trend' },
      { default: () => [h('strong', 'Unchanged')] },
    )
    expect(markup).toContain('custom-trend')
    expect(markup).toContain('data-mol-id="trend"')
    expect(markup).toContain('0%</span><strong>Unchanged</strong>')
  })

  it('derives "up" (▲) from a positive delta', () => {
    expect(html(KpiCardTrend, { delta: 12.3 })).toContain('▲')
  })

  it('derives "down" (▼) from a negative delta', () => {
    expect(html(KpiCardTrend, { delta: -4 })).toContain('▼')
  })

  it('derives "flat" (–) from a zero delta', () => {
    expect(html(KpiCardTrend, { delta: 0 })).toContain('–')
  })

  it('honours an explicit direction over the delta sign', () => {
    // positive delta but forced down
    expect(html(KpiCardTrend, { delta: 9, direction: 'down' })).toContain('▼')
  })

  it('renders the absolute value of the delta', () => {
    expect(html(KpiCardTrend, { delta: -7.5 })).toContain('7.5')
    expect(html(KpiCardTrend, { delta: -7.5 })).not.toContain('-7.5')
  })

  it('defaults the suffix to "%"', () => {
    expect(html(KpiCardTrend, { delta: 3 })).toContain('3%')
  })

  it('honours a custom suffix', () => {
    expect(html(KpiCardTrend, { delta: 3, suffix: 'pts' })).toContain('3pts')
  })

  it('marks the arrow glyph aria-hidden', () => {
    const markup = html(KpiCardTrend, { delta: 1 })
    expect(markup).toMatch(/<span aria-hidden="true">▲<\/span>/)
  })

  it('forwards className onto the wrapper', () => {
    expect(html(KpiCardTrend, { delta: 1, className: 'trend-cls' })).toContain('trend-cls')
  })
})

describe('KpiCardGrid', () => {
  it('renders its children', () => {
    const markup = html(
      KpiCardGrid,
      {},
      {
        default: () => [h('span', null, 'card-a')],
      },
    )
    expect(markup).toContain('card-a')
  })

  it('renders a single <div> wrapper', () => {
    const markup = html(KpiCardGrid, {}, { default: () => ['x'] })
    expect(markup.startsWith('<div')).toBe(true)
  })

  it('forwards className', () => {
    expect(html(KpiCardGrid, { className: 'grid-cls' }, { default: () => ['x'] })).toContain(
      'grid-cls',
    )
  })

  it('accepts custom columns + gap without throwing', () => {
    expect(() =>
      html(KpiCardGrid, { columns: 6, gap: 'lg' }, { default: () => ['x'] }),
    ).not.toThrow()
  })
})

describe('KpiCard', () => {
  it('renders compound children directly inside the card', () => {
    const markup = html(
      KpiCard,
      { className: 'custom-card' },
      {
        default: () => [
          h(
            KpiCardHeader,
            { className: 'custom-header', dataMolId: 'header' },
            {
              default: () => [h(KpiCardTitle, { upperLabel: true, children: 'Active users' })],
            },
          ),
          h(KpiCardValue, { emphasizeValue: true, children: '0' }),
        ],
      },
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
    const markup = html(KpiCard, {
      title: 'Active users',
      value: 0,
      children: h('em', 'Estimated'),
    })
    expect(markup).toContain('>Active users</span>')
    expect(markup).toContain('>0</div>')
    expect(markup).toContain('</div><em>Estimated</em>')
  })

  it('renders title and value', () => {
    const markup = html(KpiCard, {}, { title: () => ['Revenue'], value: () => ['$1,200'] })
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$1,200')
  })

  it('renders subtitle when provided', () => {
    const markup = html(
      KpiCard,
      {},
      { title: () => ['T'], value: () => ['V'], subtitle: () => ['vs last week'] },
    )
    expect(markup).toContain('vs last week')
  })

  it('omits the trend/subtitle row entirely when neither is given', () => {
    // the only spans should be inside the title row + value — no third row
    const markup = html(KpiCard, {}, { title: () => ['T'], value: () => ['V'] })
    expect(markup).not.toContain('vs last week')
  })

  it('renders icon, trend, and action slots', () => {
    const markup = html(
      KpiCard,
      {},
      {
        title: () => ['T'],
        value: () => ['V'],
        icon: () => [h('i', { 'data-slot': 'icon' })],
        trend: () => [h('span', { 'data-slot': 'trend' }, 'up')],
        action: () => [h('button', { 'data-slot': 'action' }, '...')],
      },
    )
    expect(markup).toContain('data-slot="icon"')
    expect(markup).toContain('data-slot="trend"')
    expect(markup).toContain('data-slot="action"')
  })

  it('emits a left-edge accent class when accentSide="left"', () => {
    const markup = html(KpiCard, { accentSide: 'left' }, { title: () => ['T'], value: () => ['V'] })
    expect(markup).toContain('cm-kpiCardAccentLeft')
    expect(markup).toContain('cm-kpiCardAccentColor')
  })

  it('emits a top-edge accent class when accentSide="top"', () => {
    const markup = html(KpiCard, { accentSide: 'top' }, { title: () => ['T'], value: () => ['V'] })
    expect(markup).toContain('cm-kpiCardAccentTop')
  })

  it('emits no accent class by default (accentSide="none")', () => {
    const markup = html(KpiCard, {}, { title: () => ['T'], value: () => ['V'] })
    expect(markup).not.toContain('cm-kpiCardAccentLeft')
    expect(markup).not.toContain('cm-kpiCardAccentTop')
  })

  it('honours a custom accentColor', () => {
    // A caller-supplied accent class, under an invented token so the test never
    // writes a styling library's class: the card must forward it verbatim.
    const markup = html(
      KpiCard,
      { accentSide: 'left', accentColor: 'kpi-accent-tone' },
      { title: () => ['T'], value: () => ['V'] },
    )
    expect(markup).toContain('kpi-accent-tone')
  })

  it('applies the hover-lift class when hoverLift is true', () => {
    const markup = html(KpiCard, { hoverLift: true }, { title: () => ['T'], value: () => ['V'] })
    expect(markup).toContain('cm-kpiCardHoverLift')
  })

  it('omits the hover-lift class by default', () => {
    const markup = html(KpiCard, {}, { title: () => ['T'], value: () => ['V'] })
    expect(markup).not.toContain('cm-kpiCardHoverLift')
  })

  it('forwards data-mol-id and className onto the Card', () => {
    const markup = html(
      KpiCard,
      { dataMolId: 'kpi-revenue', className: 'card-cls' },
      { title: () => ['T'], value: () => ['V'] },
    )
    expect(markup).toContain('data-mol-id="kpi-revenue"')
    expect(markup).toContain('card-cls')
  })

  it('emits the uppercase-label styling when upperLabel is true', () => {
    const markup = html(KpiCard, { upperLabel: true }, { title: () => ['T'], value: () => ['V'] })
    expect(markup).toContain('cm-kpiCardTitleUppercase')
  })

  it('emits the extrabold weight for the value when emphasizeValue is true', () => {
    const markup = html(
      KpiCard,
      { emphasizeValue: true },
      { title: () => ['T'], value: () => ['V'] },
    )
    expect(markup).toContain('cm-fontWeight-extrabold')
  })
})
