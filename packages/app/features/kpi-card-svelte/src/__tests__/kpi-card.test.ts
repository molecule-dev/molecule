// @vitest-environment jsdom
/**
 * Unit tests for the Svelte KPI card primitives — a port of
 * `@molecule/app-kpi-card-react/src/__tests__/kpi-card.test.tsx`: the same
 * behavioral assertions, rendered with a real Svelte mount (jsdom) and asserted
 * on the markup the components produce.
 *
 * @module
 */

import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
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

import KpiCard from '../KpiCard.svelte'
import KpiCardGrid from '../KpiCardGrid.svelte'
import KpiCardTrend from '../KpiCardTrend.svelte'
import KpiCardComposition from './KpiCardComposition.svelte'

/** A snippet rendering the given markup, the way a caller fills a node prop. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts one component and returns the markup it produced.
 *
 * @param component - The component to mount.
 * @param props - The props to pass.
 * @returns The component's markup.
 */
const html = <Props extends object>(component: Component<Props>, props: Props): string => {
  const instance = mount(component, { target: document.body, props })
  flushSync()
  const markup = document.body.innerHTML
  unmount(instance)
  document.body.innerHTML = ''
  return markup
}

describe('KpiCardTrend', () => {
  it('renders children after the trend delta', () => {
    const markup = html(KpiCardTrend, {
      delta: 0,
      className: 'custom-trend',
      dataMolId: 'trend',
      children: raw('<strong>Unchanged</strong>'),
    })
    const container = document.createElement('template')
    container.innerHTML = markup
    const root = container.content.querySelector('[data-mol-id="trend"]')
    expect(root?.classList.contains('custom-trend')).toBe(true)
    expect(root?.textContent?.replace(/\s/g, '')).toBe('–0%Unchanged')
    expect(root?.lastElementChild?.tagName).toBe('STRONG')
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
    const markup = html(KpiCardGrid, { children: raw('<span>card-a</span>') })
    expect(markup).toContain('card-a')
  })

  it('renders a single <div> wrapper', () => {
    const markup = html(KpiCardGrid, { children: raw('x') })
    expect(markup.startsWith('<div')).toBe(true)
  })

  it('forwards className', () => {
    expect(html(KpiCardGrid, { className: 'grid-cls', children: raw('x') })).toContain('grid-cls')
  })

  it('accepts custom columns + gap without throwing', () => {
    expect(() => html(KpiCardGrid, { columns: 6, gap: 'lg', children: raw('x') })).not.toThrow()
  })
})

describe('KpiCard', () => {
  it('renders compound children directly inside the card', () => {
    const container = document.createElement('template')
    container.innerHTML = html(KpiCardComposition, {})
    const root = container.content.querySelector('.custom-card')
    expect(root?.children).toHaveLength(2)
    expect(root?.firstElementChild?.getAttribute('data-mol-id')).toBe('header')
    expect(root?.firstElementChild?.classList.contains('custom-header')).toBe(true)
    expect(root?.firstElementChild?.textContent?.trim()).toBe('Active users')
    expect(root?.lastElementChild?.classList.contains('cm-fontWeight-extrabold')).toBe(true)
    expect(root?.lastElementChild?.textContent?.trim()).toBe('0')
  })

  it('renders children alongside legacy card content', () => {
    const container = document.createElement('template')
    container.innerHTML = html(KpiCard, {
      dataMolId: 'mixed',
      title: 'Active users',
      value: '0',
      children: raw('<em>Estimated</em>'),
    })
    const root = container.content.querySelector('[data-mol-id="mixed"]')
    expect(root?.firstElementChild?.textContent).toContain('Active users')
    expect(root?.firstElementChild?.textContent).toContain('0')
    expect(root?.lastElementChild?.textContent).toBe('Estimated')
  })

  it('renders title and value', () => {
    const markup = html(KpiCard, { title: raw('Revenue'), value: raw('$1,200') })
    expect(markup).toContain('Revenue')
    expect(markup).toContain('$1,200')
  })

  it('renders subtitle when provided', () => {
    const markup = html(KpiCard, {
      title: raw('T'),
      value: raw('V'),
      subtitle: raw('vs last week'),
    })
    expect(markup).toContain('vs last week')
  })

  it('omits the trend/subtitle row entirely when neither is given', () => {
    // the only spans should be inside the title row + value — no third row
    const markup = html(KpiCard, { title: raw('T'), value: raw('V') })
    expect(markup).not.toContain('vs last week')
  })

  it('renders icon, trend, and action slots', () => {
    const markup = html(KpiCard, {
      title: raw('T'),
      value: raw('V'),
      icon: raw('<i data-slot="icon"></i>'),
      trend: raw('<span data-slot="trend">up</span>'),
      action: raw('<button data-slot="action">...</button>'),
    })
    expect(markup).toContain('data-slot="icon"')
    expect(markup).toContain('data-slot="trend"')
    expect(markup).toContain('data-slot="action"')
  })

  it('emits a left-edge accent class when accentSide="left"', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V'), accentSide: 'left' })
    expect(markup).toContain('cm-kpiCardAccentLeft')
    expect(markup).toContain('cm-kpiCardAccentColor')
  })

  it('emits a top-edge accent class when accentSide="top"', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V'), accentSide: 'top' })
    expect(markup).toContain('cm-kpiCardAccentTop')
  })

  it('emits no accent class by default (accentSide="none")', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V') })
    expect(markup).not.toContain('cm-kpiCardAccentLeft')
    expect(markup).not.toContain('cm-kpiCardAccentTop')
  })

  it('honours a custom accentColor', () => {
    // A caller-supplied accent class, under an invented token so the test never
    // writes a styling library's class: the card must forward it verbatim.
    const markup = html(KpiCard, {
      title: raw('T'),
      value: raw('V'),
      accentSide: 'left',
      accentColor: 'kpi-accent-tone',
    })
    expect(markup).toContain('kpi-accent-tone')
  })

  it('applies the hover-lift class when hoverLift is true', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V'), hoverLift: true })
    expect(markup).toContain('cm-kpiCardHoverLift')
  })

  it('omits the hover-lift class by default', () => {
    expect(html(KpiCard, { title: raw('T'), value: raw('V') })).not.toContain('cm-kpiCardHoverLift')
  })

  it('forwards data-mol-id and className onto the Card', () => {
    const markup = html(KpiCard, {
      title: raw('T'),
      value: raw('V'),
      dataMolId: 'kpi-revenue',
      className: 'card-cls',
    })
    expect(markup).toContain('data-mol-id="kpi-revenue"')
    expect(markup).toContain('card-cls')
  })

  it('emits the uppercase-label styling when upperLabel is true', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V'), upperLabel: true })
    expect(markup).toContain('cm-kpiCardTitleUppercase')
  })

  it('emits the extrabold weight for the value when emphasizeValue is true', () => {
    const markup = html(KpiCard, { title: raw('T'), value: raw('V'), emphasizeValue: true })
    expect(markup).toContain('cm-fontWeight-extrabold')
  })
})
