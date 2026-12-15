// @vitest-environment jsdom
/**
 * Unit tests of `HeroMetricCard` / `HeroMetricTrendChip` — the port of
 * `@molecule/app-hero-metric-card-react/src/__tests__/HeroMetricCard.test.tsx`:
 * the same test names and the same behavioral assertions, mounted through
 * Angular's real renderer (the same `createApplication` + JIT host approach
 * the conformance kit's Angular adapter uses) with the real Tailwind ClassMap.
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

import { provideDomPlacement } from '@molecule/app-angular'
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
} from '../hero-metric-card.component.js'
import { HeroMetricTrendChip } from '../hero-metric-trend-chip.component.js'
import type { HeroMetricAccent } from '../types.js'

// Wire a real ClassMap once for the whole test file so `getClassMap()`
// inside the components under test resolves to the Tailwind bond — the same
// bond the React suite's setup wires.
setClassMap(classMap)

/** The bonded ClassMap: what it gives for an accent's color variant is what the bar must carry. */
const cm = getClassMap()

/** A projected progress ring, the way a caller fills the `progressRing` slot. */
const RING_SLOT =
  '<ng-container ngProjectAs="[slot=progressRing]"><span data-testid="ring">ring</span></ng-container>'

/** A projected icon, the way a caller fills the `icon` slot. */
const ICON_SLOT =
  '<ng-container ngProjectAs="[slot=icon]"><span data-testid="icon">i</span></ng-container>'

/**
 * The host template for a card rendering: every prop bound, plus the caller's
 * projected slots.
 *
 * @param slots - The projected slot markup.
 * @returns The host template.
 */
const template = (slots = ''): string =>
  `<div mol-hero-metric-card [title]="p['title']" [value]="p['value']" [unit]="p['unit']" [trend]="p['trend']" [subtitle]="p['subtitle']" [accent]="p['accent']" [onClick]="p['onClick']" [loading]="p['loading']" [className]="p['className']" [dataMolId]="p['dataMolId']">${slots}</div>`

/** A mounted spec host: its DOM, a props setter, a flush and a teardown. */
interface Mounted {
  /** The host element whose children the component template produced. */
  readonly host: HTMLElement
  /** Merges props over the current ones and flushes change detection. */
  setProps(next: Record<string, unknown>): Promise<void>
  /** Flushes change detection (after a locale switch, say). */
  flush(): void
  /** Destroys the app and removes the host. */
  destroy(): Promise<void>
}

/**
 * Mounts one standalone component through a JIT host template, written
 * exactly the way an Angular app would write it.
 *
 * @param component - The component class under test.
 * @param hostTemplate - The host template.
 * @param props - The props object the template reads as `p['name']`.
 * @returns The mounted host.
 */
async function mount(
  component: Type<unknown> | Type<unknown>[],
  hostTemplate: string,
  props: Record<string, unknown> = {},
): Promise<Mounted> {
  const Host = Component({
    selector: 'mol-spec-host',
    standalone: true,
    imports: Array.isArray(component) ? component : [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: hostTemplate,
  })(
    class SpecHost {
      /** The props the template binds. */
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  // Two passes: the first mounts, the second reflects the optional-region
  // signals `ngAfterViewInit` settles.
  appRef.tick()
  appRef.tick()
  return {
    host,
    flush: () => appRef.tick(),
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

/** The component's own host element (the Card `div`). */
const cardEl = (host: HTMLElement): HTMLElement => {
  const el = host.querySelector('[mol-hero-metric-card]')
  if (!el) throw new Error('no HeroMetricCard host rendered')
  return el as HTMLElement
}

const mounted: Mounted[] = []

/**
 * Mounts a {@link HeroMetricCard} and remembers it for teardown.
 *
 * @param props - The card props.
 * @param slots - The projected slot markup.
 * @returns The mounted host.
 */
const render = async (props: Record<string, unknown> = {}, slots = ''): Promise<Mounted> => {
  const m = await mount(HeroMetricCard as Type<unknown>, template(slots), props)
  mounted.push(m)
  return m
}

afterEach(async () => {
  for (const m of mounted.splice(0)) await m.destroy()
  // Reset the global i18n singleton to a clean English provider so a locale
  // override registered in one test can't bleed into the next.
  setProvider(createSimpleI18nProvider('en'))
})

describe('<HeroMetricCard>', () => {
  it('keeps a consumer list in order when an item is inserted in the middle of progressRing', async () => {
    const m = await render(
      { title: 'Active users', value: '42', xs: [1, 3] },
      '@for (x of p[\'xs\']; track x) {<span slot="progressRing"><b>{{ x }}</b></span>}',
    )
    const texts = (): string[] =>
      Array.from(cardEl(m.host).querySelectorAll('b')).map((el) => el.textContent ?? '')
    expect(texts()).toEqual(['1', '3'])
    await m.setProps({ xs: [1, 2, 3] })
    expect(texts()).toEqual(['1', '2', '3'])
    await m.setProps({ xs: [1, 3] })
    expect(texts()).toEqual(['1', '3'])
  })

  it('renders the title, value, and unit', async () => {
    const m = await render({ title: 'Calories', value: '1,820', unit: 'kcal' })
    expect(cardEl(m.host).textContent).toContain('Calories')
    expect(cardEl(m.host).textContent).toContain('1,820')
    expect(cardEl(m.host).textContent).toContain('kcal')
  })

  it('renders an upward trend chip with the provided delta', async () => {
    const m = await render({
      title: 'Steps',
      value: '9,420',
      trend: { direction: 'up', delta: '+12%' },
    })
    expect(cardEl(m.host).textContent).toContain('+12%')
    expect(cardEl(m.host).textContent).toContain('▲')
  })

  it('renders a downward trend chip', async () => {
    const m = await render({
      title: 'Resting HR',
      value: '58',
      unit: 'bpm',
      trend: { direction: 'down', delta: '-3 bpm' },
    })
    expect(cardEl(m.host).textContent).toContain('-3 bpm')
    expect(cardEl(m.host).textContent).toContain('▼')
  })

  it('renders the progressRing slot when provided', async () => {
    const m = await render({ title: 'Sleep score', value: '84' }, RING_SLOT)
    expect(cardEl(m.host).querySelector('[data-testid="ring"]')).not.toBeNull()
  })

  it('falls back to the icon slot when no progressRing is provided', async () => {
    const m = await render({ title: 'Mood', value: ':-)' }, ICON_SLOT)
    expect(cardEl(m.host).querySelector('[data-testid="icon"]')).not.toBeNull()
  })

  it('hides the trend / value and announces a busy state when loading', async () => {
    const m = await render({
      title: 'Workout',
      value: '42 min',
      loading: true,
      trend: { direction: 'up', delta: '+5 min' },
    })
    expect(cardEl(m.host).textContent).not.toContain('42 min')
    expect(cardEl(m.host).textContent).not.toContain('+5 min')
    expect(cardEl(m.host).querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(cardEl(m.host).querySelector('[role="status"]')).not.toBeNull()
  })

  it('invokes onClick when the card is interactive', async () => {
    const onClick = vi.fn()
    const m = await render({ title: 'Vitals', value: 'OK', onClick })
    const card = cardEl(m.host)
    expect(card.getAttribute('role')).toBe('button')
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('omits the accent bar when no accent is provided', async () => {
    const m = await render({ title: 'X', value: '1' })
    expect(cardEl(m.host).querySelector('[aria-hidden="true"]')).toBeNull()
  })

  it('renders a real theme-colored accent bar for every semantic token (danger/neutral included)', async () => {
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
      const m = await render({ title: 'X', value: '1', accent })
      const bar = cardEl(m.host).querySelector('[aria-hidden="true"]') as HTMLElement | null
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

  it('applies a raw CSS color string as an inline accent-bar background', async () => {
    const m = await render({ title: 'X', value: '1', accent: '#ff8800' })
    const bar = cardEl(m.host).querySelector('[aria-hidden="true"]') as HTMLElement | null
    expect(bar).not.toBeNull()
    // jsdom normalizes hex to rgb when re-read; just confirm a background is set.
    expect(bar!.style.backgroundColor).not.toBe('')
  })

  it('styles muted text with the real theme token (cm.textMuted)', async () => {
    const m = await render({ title: 'Calories', value: '1,820', unit: 'kcal', subtitle: 'today' })
    expect(cardEl(m.host).innerHTML).toContain(cm.textMuted)
  })

  it('accepts a dataMolId prop without crashing (forwarded if Card supports it)', async () => {
    const m = await render({ title: 'X', value: '1', dataMolId: 'hero-card-test' })
    expect(cardEl(m.host).getAttribute('data-mol-id')).toBe('hero-card-test')
  })

  it('shows and removes the unit wrapper in the pass where the consumer @if adds and removes its content', async () => {
    const m = await render(
      { title: 'X', value: '1', on: false },
      `@if (p['on']) {<span slot="unit" data-unit>kg</span>}`,
    )
    // React renders the unit span only when a unit is supplied.
    expect(cardEl(m.host).querySelector('[data-unit]')).toBeNull()
    expect(cardEl(m.host).textContent).not.toContain('kg')
    await m.setProps({ on: true })
    const unit = cardEl(m.host).querySelector('[data-unit]')
    // React renders the projected unit bare inside its own span.
    expect(unit).not.toBeNull()
    expect(unit?.parentElement?.tagName).toBe('SPAN')
    expect(cardEl(m.host).textContent).toContain('kg')
    await m.setProps({ on: false })
    expect(cardEl(m.host).querySelector('[data-unit]')).toBeNull()
    expect(cardEl(m.host).textContent).not.toContain('kg')
  })

  it('renders custom children without legacy title and value props', async () => {
    const m = await render(
      { className: 'custom-hero' },
      '<span data-testid="custom">Custom metric</span>',
    )
    expect(cardEl(m.host).className).toContain('custom-hero')
    expect(cardEl(m.host).querySelector('[data-testid="custom"]')?.textContent).toBe(
      'Custom metric',
    )
  })

  it('renders children alongside legacy hero metric content', async () => {
    const m = await render(
      { title: 'Steps', value: '9,420' },
      '<span data-testid="extra">Goal met</span>',
    )
    expect(cardEl(m.host).textContent).toContain('Steps')
    expect(cardEl(m.host).textContent).toContain('9,420')
    expect(cardEl(m.host).querySelector('[data-testid="extra"]')?.textContent).toBe('Goal met')
  })

  it('renders compound sub-components with children and className', async () => {
    const m = await mount(
      [
        HeroMetricCard as Type<unknown>,
        HeroMetricCardBody as Type<unknown>,
        HeroMetricCardTitle as Type<unknown>,
        HeroMetricCardValue as Type<unknown>,
        HeroMetricCardUnit as Type<unknown>,
        HeroMetricCardSubtitle as Type<unknown>,
        HeroMetricCardAside as Type<unknown>,
      ],
      `<div mol-hero-metric-card [className]="'root-cls'">
        <div mol-hero-metric-card-body [className]="'body-cls'" [dataMolId]="'hmc-body'">
          <span mol-hero-metric-card-title [className]="'ttl-cls'" [dataMolId]="'hmc-ttl'">Revenue</span>
          <span mol-hero-metric-card-value [className]="'val-cls'" [dataMolId]="'hmc-val'">$84k</span>
          <span mol-hero-metric-card-unit [className]="'unit-cls'" [dataMolId]="'hmc-unit'">USD</span>
          <span mol-hero-metric-card-subtitle [className]="'sub-cls'" [dataMolId]="'hmc-sub'">vs last month</span>
        </div>
        <div mol-hero-metric-card-aside [className]="'aside-cls'" [dataMolId]="'hmc-aside'">Ring</div>
      </div>`,
    )
    mounted.push(m)
    expect(m.host.innerHTML).toContain('root-cls')
    expect(m.host.innerHTML).toContain('body-cls')
    expect(m.host.innerHTML).toContain('ttl-cls')
    expect(m.host.innerHTML).toContain('val-cls')
    expect(m.host.innerHTML).toContain('unit-cls')
    expect(m.host.innerHTML).toContain('sub-cls')
    expect(m.host.innerHTML).toContain('aside-cls')
    expect(m.host.innerHTML).toContain('data-mol-id="hmc-aside"')
  })
})

/** The host template for a trend chip rendering. */
const CHIP_TEMPLATE = `<span mol-hero-metric-trend-chip [trend]="p['trend']" [className]="p['className']"></span>`

describe('<HeroMetricTrendChip>', () => {
  it('renders the arrow and delta of an upward trend', async () => {
    const m = await mount(HeroMetricTrendChip as Type<unknown>, CHIP_TEMPLATE, {
      trend: { direction: 'up', delta: '+12%' },
    })
    mounted.push(m)
    expect(m.host.textContent).toContain('▲')
    expect(m.host.textContent).toContain('+12%')
    expect(m.host.querySelector('[aria-label="Trending up"]')).not.toBeNull()
  })

  it('renders the arrow and delta of a downward trend', async () => {
    const m = await mount(HeroMetricTrendChip as Type<unknown>, CHIP_TEMPLATE, {
      trend: { direction: 'down', delta: '-3 bpm' },
    })
    mounted.push(m)
    expect(m.host.textContent).toContain('▼')
    expect(m.host.querySelector('[aria-label="Trending down"]')).not.toBeNull()
  })

  it('forwards className onto the chip', async () => {
    const m = await mount(HeroMetricTrendChip as Type<unknown>, CHIP_TEMPLATE, {
      trend: { direction: 'up', delta: '+1%' },
      className: 'parity-token',
    })
    mounted.push(m)
    expect(m.host.innerHTML).toContain('parity-token')
  })

  it('renders custom children inside HeroMetricTrendChip', async () => {
    const m = await mount(
      HeroMetricTrendChip as Type<unknown>,
      `<span mol-hero-metric-trend-chip [trend]="p['trend']" [className]="p['className']"><span data-testid="chip-extra">today</span></span>`,
      { trend: { direction: 'up', delta: '+4%' }, className: 'chip-cls' },
    )
    mounted.push(m)
    expect(m.host.innerHTML).toContain('chip-cls')
    expect(m.host.textContent).toContain('+4%')
    expect(m.host.querySelector('[data-testid="chip-extra"]')?.textContent).toBe('today')
  })
})
