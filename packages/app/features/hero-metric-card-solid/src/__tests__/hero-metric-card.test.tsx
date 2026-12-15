// @vitest-environment jsdom
/**
 * Unit tests for the Solid `HeroMetricCard` / `HeroMetricTrendChip` — a port of
 * `@molecule/app-hero-metric-card-react/src/__tests__/HeroMetricCard.test.tsx`:
 * the same test names and the same behavioral assertions, rendered with Solid
 * in jsdom (and the real Tailwind ClassMap) and asserted on the markup the
 * components produce.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'
import { getClassMap, setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import {
  HeroMetricCard,
  HeroMetricCardAside,
  HeroMetricCardBody,
  HeroMetricCardSubtitle,
  HeroMetricCardTitle,
  HeroMetricCardUnit,
  HeroMetricCardValue,
} from '../HeroMetricCard.jsx'
import { HeroMetricTrendChip } from '../HeroMetricTrendChip.jsx'
import type { HeroMetricAccent } from '../types.js'

// Wire a real ClassMap once for the whole test file so `getClassMap()`
// inside the components under test resolves to the Tailwind bond — the same
// bond the React suite's setup wires.
setClassMap(classMap)

/** The bonded ClassMap: what it gives for an accent's color variant is what the bar must carry. */
const cm = getClassMap()

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  // Reset the global i18n singleton to a clean English provider so a locale
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

/**
 * Renders one view with Solid's browser renderer and tears it down after the
 * test.
 *
 * @param view - The view to render.
 * @returns The host element.
 */
function mount(view: () => JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(view, container))
  return container
}

describe('<HeroMetricCard>', () => {
  it('renders the title, value, and unit', () => {
    const container = mount(() => <HeroMetricCard title="Calories" value="1,820" unit="kcal" />)
    expect(container.textContent).toContain('Calories')
    expect(container.textContent).toContain('1,820')
    expect(container.textContent).toContain('kcal')
  })

  it('renders an upward trend chip with the provided delta', () => {
    const container = mount(() => (
      <HeroMetricCard title="Steps" value="9,420" trend={{ direction: 'up', delta: '+12%' }} />
    ))
    expect(container.textContent).toContain('+12%')
    expect(container.textContent).toContain('▲')
  })

  it('renders a downward trend chip', () => {
    const container = mount(() => (
      <HeroMetricCard
        title="Resting HR"
        value="58"
        unit="bpm"
        trend={{ direction: 'down', delta: '-3 bpm' }}
      />
    ))
    expect(container.textContent).toContain('-3 bpm')
    expect(container.textContent).toContain('▼')
  })

  it('renders the progressRing slot when provided', () => {
    const container = mount(() => (
      <HeroMetricCard title="Sleep score" value="84" progressRing={<span data-testid="ring" />} />
    ))
    expect(container.querySelector('[data-testid="ring"]')).not.toBeNull()
  })

  it('falls back to the icon slot when no progressRing is provided', () => {
    const container = mount(() => (
      <HeroMetricCard title="Mood" value=":-)" icon={<span data-testid="icon" />} />
    ))
    expect(container.querySelector('[data-testid="icon"]')).not.toBeNull()
  })

  it('hides the trend / value and announces a busy state when loading', () => {
    const container = mount(() => (
      <HeroMetricCard
        title="Workout"
        value="42 min"
        loading
        trend={{ direction: 'up', delta: '+5 min' }}
      />
    ))
    expect(container.textContent).not.toContain('42 min')
    expect(container.textContent).not.toContain('+5 min')
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(container.querySelector('[role="status"]')).not.toBeNull()
  })

  it('invokes onClick when the card is interactive', () => {
    const onClick = vi.fn()
    const container = mount(() => <HeroMetricCard title="Vitals" value="OK" onClick={onClick} />)
    const card = container.querySelector('[role="button"]')
    expect(card).not.toBeNull()
    if (card) card.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('omits the accent bar when no accent is provided', () => {
    const container = mount(() => <HeroMetricCard title="X" value="1" />)
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull()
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
      const container = mount(() => <HeroMetricCard title="X" value="1" accent={accent} />)
      const bar = container.querySelector('[aria-hidden="true"]') as HTMLElement | null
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
    const container = mount(() => <HeroMetricCard title="X" value="1" accent="#ff8800" />)
    const bar = container.querySelector('[aria-hidden="true"]') as HTMLElement | null
    expect(bar).not.toBeNull()
    // jsdom normalizes hex to rgb when re-read; just confirm a background is set.
    expect(bar!.style.backgroundColor).not.toBe('')
  })

  it('styles muted text with the real theme token (cm.textMuted)', () => {
    const container = mount(() => (
      <HeroMetricCard title="Calories" value="1,820" unit="kcal" subtitle="today" />
    ))
    expect(container.innerHTML).toContain(cm.textMuted)
  })

  it('accepts a dataMolId prop without crashing (forwarded if Card supports it)', () => {
    expect(() =>
      mount(() => <HeroMetricCard title="X" value="1" dataMolId="hero-card-test" />),
    ).not.toThrow()
  })

  it('renders custom children without legacy title and value props', () => {
    const container = mount(() => (
      <HeroMetricCard className="custom-hero">
        <span data-testid="custom">Custom metric</span>
      </HeroMetricCard>
    ))
    expect(container.innerHTML).toContain('custom-hero')
    expect(container.querySelector('[data-testid="custom"]')?.textContent).toBe('Custom metric')
  })

  it('renders children alongside legacy hero metric content', () => {
    const container = mount(() => (
      <HeroMetricCard title="Steps" value="9,420">
        <span data-testid="extra">Goal met</span>
      </HeroMetricCard>
    ))
    expect(container.textContent).toContain('Steps')
    expect(container.textContent).toContain('9,420')
    expect(container.querySelector('[data-testid="extra"]')?.textContent).toBe('Goal met')
  })

  it('renders compound sub-components with children and className', () => {
    const container = mount(() => (
      <HeroMetricCard className="root-cls">
        <HeroMetricCardBody className="body-cls" dataMolId="hmc-body">
          <HeroMetricCardTitle className="ttl-cls" dataMolId="hmc-ttl">
            Revenue
          </HeroMetricCardTitle>
          <HeroMetricCardValue className="val-cls" dataMolId="hmc-val">
            $84k
          </HeroMetricCardValue>
          <HeroMetricCardUnit className="unit-cls" dataMolId="hmc-unit">
            USD
          </HeroMetricCardUnit>
          <HeroMetricCardSubtitle className="sub-cls" dataMolId="hmc-sub">
            vs last month
          </HeroMetricCardSubtitle>
        </HeroMetricCardBody>
        <HeroMetricCardAside className="aside-cls" dataMolId="hmc-aside">
          Ring
        </HeroMetricCardAside>
      </HeroMetricCard>
    ))
    expect(container.innerHTML).toContain('root-cls')
    expect(container.innerHTML).toContain('body-cls')
    expect(container.innerHTML).toContain('ttl-cls')
    expect(container.innerHTML).toContain('val-cls')
    expect(container.innerHTML).toContain('unit-cls')
    expect(container.innerHTML).toContain('sub-cls')
    expect(container.innerHTML).toContain('aside-cls')
    expect(container.innerHTML).toContain('data-mol-id="hmc-aside"')
  })
})

describe('<HeroMetricTrendChip>', () => {
  it('renders the arrow and delta of an upward trend', () => {
    const container = mount(() => (
      <HeroMetricTrendChip trend={{ direction: 'up', delta: '+12%' }} />
    ))
    expect(container.textContent).toContain('▲')
    expect(container.textContent).toContain('+12%')
    expect(container.querySelector('[aria-label="Trending up"]')).not.toBeNull()
  })

  it('renders the arrow and delta of a downward trend', () => {
    const container = mount(() => (
      <HeroMetricTrendChip trend={{ direction: 'down', delta: '-3 bpm' }} />
    ))
    expect(container.textContent).toContain('▼')
    expect(container.querySelector('[aria-label="Trending down"]')).not.toBeNull()
  })

  it('forwards className onto the chip', () => {
    const container = mount(() => (
      <HeroMetricTrendChip trend={{ direction: 'up', delta: '+1%' }} className="parity-token" />
    ))
    expect(container.innerHTML).toContain('parity-token')
  })

  it('renders custom children inside HeroMetricTrendChip', () => {
    const container = mount(() => (
      <HeroMetricTrendChip trend={{ direction: 'up', delta: '+4%' }} className="chip-cls">
        <span data-testid="chip-extra">today</span>
      </HeroMetricTrendChip>
    ))
    expect(container.innerHTML).toContain('chip-cls')
    expect(container.textContent).toContain('+4%')
    expect(container.querySelector('[data-testid="chip-extra"]')?.textContent).toBe('today')
  })
})
