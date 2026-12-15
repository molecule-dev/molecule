// @vitest-environment jsdom
/**
 * Unit tests for `HeroMetricCard` / `HeroMetricTrendChip` — the port of
 * `@molecule/app-hero-metric-card-react/src/__tests__/HeroMetricCard.test.tsx`:
 * the same test names and the same behavioral assertions, rendered with a real
 * Svelte mount (jsdom) and the real Tailwind ClassMap.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { getClassMap, setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import HeroMetricCard from '../HeroMetricCard.svelte'
import HeroMetricCardAside from '../HeroMetricCardAside.svelte'
import HeroMetricCardBody from '../HeroMetricCardBody.svelte'
import HeroMetricCardSubtitle from '../HeroMetricCardSubtitle.svelte'
import HeroMetricCardTitle from '../HeroMetricCardTitle.svelte'
import HeroMetricCardUnit from '../HeroMetricCardUnit.svelte'
import HeroMetricCardValue from '../HeroMetricCardValue.svelte'
import HeroMetricTrendChip from '../HeroMetricTrendChip.svelte'
import type { HeroMetricAccent, HeroMetricTrend } from '../types.js'

// Wire a real ClassMap once for the whole test file so `getClassMap()`
// inside the components under test resolves to the Tailwind bond — the same
// bond the React suite's setup wires.
setClassMap(classMap)

/** The bonded ClassMap: what it gives for an accent's color variant is what the bar must carry. */
const cm = getClassMap()

/** A snippet rendering the given markup, the way a caller fills a slot. */
const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

const instances: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of instances.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
  // Reset the global i18n singleton to a clean English provider so a locale
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

/**
 * Mounts a component and returns its rendered root element.
 *
 * @param component - The component to mount.
 * @param props - Its props.
 * @returns The element holding the component's DOM.
 */
function render<Props extends Record<string, unknown>, Exports extends Record<string, unknown>>(
  component: Component<Props, Exports>,
  props: Props,
): HTMLElement {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(component, { target, props })
  instances.push(instance)
  flushSync()
  return target
}

describe('<HeroMetricCard>', () => {
  it('renders the title, value, and unit', () => {
    const host = render(HeroMetricCard, { title: 'Calories', value: '1,820', unit: 'kcal' })
    expect(host.textContent).toContain('Calories')
    expect(host.textContent).toContain('1,820')
    expect(host.textContent).toContain('kcal')
  })

  it('renders an upward trend chip with the provided delta', () => {
    const host = render(HeroMetricCard, {
      title: 'Steps',
      value: '9,420',
      trend: { direction: 'up', delta: '+12%' } satisfies HeroMetricTrend,
    })
    expect(host.textContent).toContain('+12%')
    expect(host.textContent).toContain('▲')
  })

  it('renders a downward trend chip', () => {
    const host = render(HeroMetricCard, {
      title: 'Resting HR',
      value: '58',
      unit: 'bpm',
      trend: { direction: 'down', delta: '-3 bpm' } satisfies HeroMetricTrend,
    })
    expect(host.textContent).toContain('-3 bpm')
    expect(host.textContent).toContain('▼')
  })

  it('renders the progressRing slot when provided', () => {
    const host = render(HeroMetricCard, {
      title: 'Sleep score',
      value: '84',
      progressRing: raw('<span data-testid="ring">ring</span>'),
    })
    expect(host.querySelector('[data-testid="ring"]')).not.toBeNull()
  })

  it('falls back to the icon slot when no progressRing is provided', () => {
    const host = render(HeroMetricCard, {
      title: 'Mood',
      value: ':-)',
      icon: raw('<span data-testid="icon">i</span>'),
    })
    expect(host.querySelector('[data-testid="icon"]')).not.toBeNull()
  })

  it('hides the trend / value and announces a busy state when loading', () => {
    const host = render(HeroMetricCard, {
      title: 'Workout',
      value: '42 min',
      loading: true,
      trend: { direction: 'up', delta: '+5 min' } satisfies HeroMetricTrend,
    })
    expect(host.textContent).not.toContain('42 min')
    expect(host.textContent).not.toContain('+5 min')
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(host.querySelector('[role="status"]')).not.toBeNull()
  })

  it('invokes onClick when the card is interactive', () => {
    const onClick = vi.fn()
    const host = render(HeroMetricCard, { title: 'Vitals', value: 'OK', onClick })
    const card = host.querySelector('[role="button"]')
    expect(card).not.toBeNull()
    if (card) card.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('omits the accent bar when no accent is provided', () => {
    const host = render(HeroMetricCard, { title: 'X', value: '1' })
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull()
  })

  it('renders a real theme-colored accent bar for every semantic token (danger/neutral included)', () => {
    // Each semantic accent must resolve to a REAL, theme-aware ClassMap color
    // token — `danger → error`, `neutral → secondary` (the theme has no
    // `danger`/`neutral` token) — and NEVER a nonexistent `--mol-color-*` var.
    // The expected value is what `cm.progressColor()` gives for the variant the
    // component routes the accent through, never a class written as text.
    const cases: Array<[HeroMetricAccent, string]> = [
      ['primary', cm.progressColor('primary')],
      ['success', cm.progressColor('success')],
      ['warning', cm.progressColor('warning')],
      ['danger', cm.progressColor('error')],
      ['info', cm.progressColor('info')],
      ['neutral', cm.progressColor('secondary')],
    ]
    for (const [accent, expectedClass] of cases) {
      const host = render(HeroMetricCard, { title: 'X', value: '1', accent })
      const bar = host.querySelector('[aria-hidden="true"]') as HTMLElement | null
      expect(bar, `accent="${accent}" should render an accent bar`).not.toBeNull()
      expect(bar?.className, `accent="${accent}" color class`).toContain(expectedClass)
      expect(bar?.className ?? '', `accent="${accent}" must not use --mol-color-*`).not.toContain(
        '--mol-color-',
      )
      expect(
        bar?.getAttribute('style') ?? '',
        `accent="${accent}" must not inline --mol-color-*`,
      ).not.toContain('--mol-color-')
    }
  })

  it('applies a raw CSS color string as an inline accent-bar background', () => {
    const host = render(HeroMetricCard, { title: 'X', value: '1', accent: '#ff8800' })
    const bar = host.querySelector('[aria-hidden="true"]') as HTMLElement | null
    expect(bar).not.toBeNull()
    // jsdom normalizes hex to rgb when re-read; just confirm a background is set.
    expect(bar!.style.backgroundColor).not.toBe('')
  })

  it('styles muted text with the real theme token (cm.textMuted)', () => {
    const host = render(HeroMetricCard, {
      title: 'Calories',
      value: '1,820',
      unit: 'kcal',
      subtitle: 'today',
    })
    expect(host.innerHTML).toContain(cm.textMuted)
  })

  it('accepts a dataMolId prop without crashing (forwarded if Card supports it)', () => {
    expect(() =>
      render(HeroMetricCard, { title: 'X', value: '1', dataMolId: 'hero-card-test' }),
    ).not.toThrow()
  })

  it('renders custom children without legacy title and value props', () => {
    const host = render(HeroMetricCard, {
      className: 'custom-hero',
      children: raw('<span data-testid="custom">Custom metric</span>'),
    })
    expect(host.innerHTML).toContain('custom-hero')
    expect(host.querySelector('[data-testid="custom"]')?.textContent).toBe('Custom metric')
  })

  it('renders children alongside legacy hero metric content', () => {
    const host = render(HeroMetricCard, {
      title: 'Steps',
      value: '9,420',
      children: raw('<span data-testid="extra">Goal met</span>'),
    })
    expect(host.textContent).toContain('Steps')
    expect(host.textContent).toContain('9,420')
    expect(host.querySelector('[data-testid="extra"]')?.textContent).toBe('Goal met')
  })

  it('renders compound sub-components with children and className', () => {
    expect(
      render(HeroMetricCardBody, { className: 'body-cls', dataMolId: 'hmc-body', children: 'B' })
        .innerHTML,
    ).toContain('body-cls')
    expect(
      render(HeroMetricCardTitle, { className: 'ttl-cls', dataMolId: 'hmc-ttl', children: 'Rev' })
        .innerHTML,
    ).toContain('ttl-cls')
    expect(
      render(HeroMetricCardValue, { className: 'val-cls', dataMolId: 'hmc-val', children: '$84k' })
        .innerHTML,
    ).toContain('val-cls')
    expect(
      render(HeroMetricCardUnit, { className: 'unit-cls', dataMolId: 'hmc-unit', children: 'USD' })
        .innerHTML,
    ).toContain('unit-cls')
    expect(
      render(HeroMetricCardSubtitle, { className: 'sub-cls', dataMolId: 'hmc-sub', children: 'vs' })
        .innerHTML,
    ).toContain('sub-cls')
    const aside = render(HeroMetricCardAside, {
      className: 'aside-cls',
      dataMolId: 'hmc-aside',
      children: 'Ring',
    }).innerHTML
    expect(aside).toContain('aside-cls')
    expect(aside).toContain('data-mol-id="hmc-aside"')
  })
})

describe('<HeroMetricTrendChip>', () => {
  it('renders the arrow and delta of an upward trend', () => {
    const host = render(HeroMetricTrendChip, {
      trend: { direction: 'up', delta: '+12%' } satisfies HeroMetricTrend,
    })
    expect(host.textContent).toContain('▲')
    expect(host.textContent).toContain('+12%')
    expect(host.querySelector('[aria-label="Trending up"]')).not.toBeNull()
  })

  it('renders the arrow and delta of a downward trend', () => {
    const host = render(HeroMetricTrendChip, {
      trend: { direction: 'down', delta: '-3 bpm' } satisfies HeroMetricTrend,
    })
    expect(host.textContent).toContain('▼')
    expect(host.querySelector('[aria-label="Trending down"]')).not.toBeNull()
  })

  it('forwards className onto the chip', () => {
    const host = render(HeroMetricTrendChip, {
      trend: { direction: 'up', delta: '+1%' } satisfies HeroMetricTrend,
      className: 'parity-token',
    })
    expect(host.innerHTML).toContain('parity-token')
  })

  it('renders custom children inside HeroMetricTrendChip', () => {
    const host = render(HeroMetricTrendChip, {
      trend: { direction: 'up', delta: '+4%' } satisfies HeroMetricTrend,
      className: 'chip-cls',
      children: raw('<span data-testid="chip-extra">today</span>'),
    })
    expect(host.innerHTML).toContain('chip-cls')
    expect(host.textContent).toContain('+4%')
    expect(host.querySelector('[data-testid="chip-extra"]')?.textContent).toBe('today')
  })
})
