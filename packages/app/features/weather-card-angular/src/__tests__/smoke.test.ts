// @vitest-environment jsdom
/**
 * Unit tests for `@molecule/app-weather-card-angular` — a port of
 * `@molecule/app-weather-card-react/src/__tests__/smoke.test.ts`: the same
 * test names and the same assertions, with the Angular binding standing in for
 * the React one.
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
import { describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_t, p) =>
          typeof p === 'string' && p === 'cn'
            ? (...args: unknown[]) =>
                args
                  .flat(Infinity)
                  .map((c) => (typeof c === 'function' ? c() : c))
                  .filter((c) => typeof c === 'string' && c.length > 0)
                  .join(' ')
            : (...args: unknown[]) => `mock-${String(p)}-${args.join('-')}`,
      },
    ),
}))
vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (_k: string, _v: unknown, opts: { defaultValue?: string }) => opts?.defaultValue ?? '',
  }),
}))

describe('package smoke', () => {
  it('module imports without throwing', async () => {
    const mod = await import('../index.js')
    expect(mod).toBeDefined()
    expect(typeof mod).toBe('object')
  })
})

describe('WeatherCard', () => {
  /**
   * Mounts the card through a JIT host template that projects a consumer list
   * into the eyebrow slot.
   *
   * @param props - The props the template reads as `p['name']`.
   * @param content - The projected content.
   * @param siblings - Wrap the card in fixed `<i>a</i>` / `<i>b</i>` neighbours.
   * @returns The mounted host and a props setter.
   */
  async function mount(
    props: Record<string, unknown>,
    content = `@for (x of p['xs']; track x) {<b slot="eyebrow">{{ x }}</b>}`,
    siblings = false,
  ): Promise<{
    host: HTMLElement
    setProps: (next: Record<string, unknown>) => Promise<void>
    destroy: () => void
  }> {
    const { WeatherCard } = await import('../weather-card.component.js')
    const Host = Component({
      selector: 'mol-weather-host',
      standalone: true,
      imports: [WeatherCard as Type<unknown>],
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `${siblings ? '<i>a</i>' : ''}<div mol-weather-card [locationName]="'Here'" [alertLevel]="p['alertLevel']">${content}</div>${siblings ? '<i>b</i>' : ''}`,
    })(
      class WeatherHost {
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
    appRef.tick()
    return {
      host,
      setProps: async (next: Record<string, unknown>) => {
        ref.instance.p = { ...ref.instance.p, ...next }
        ref.changeDetectorRef.markForCheck()
        appRef.tick()
      },
      destroy: () => {
        appRef.destroy()
        host.remove()
      },
    }
  }

  it('keeps a consumer list in order when an item is inserted in the middle of the eyebrow slot', async () => {
    const m = await mount({ xs: ['a', 'c'] })
    try {
      const shown = (): (string | null)[] =>
        Array.from(m.host.querySelectorAll('p b')).map((el) => el.textContent)
      expect(shown()).toEqual(['a', 'c'])
      await m.setProps({ xs: ['a', 'b', 'c'] })
      expect(shown()).toEqual(['a', 'b', 'c'])
      await m.setProps({ xs: ['a', 'c'] })
      expect(shown()).toEqual(['a', 'c'])
    } finally {
      m.destroy()
    }
  })

  it('shows and removes the eyebrow wrapper in the pass where the consumer @if adds and removes its content', async () => {
    const m = await mount({ on: false }, `@if (p['on']) {<b slot="eyebrow" data-eyebrow></b>}`)
    try {
      const eyebrow = (): HTMLElement | null => m.host.querySelector('[data-eyebrow]')
      // No projected eyebrow: React renders no eyebrow paragraph.
      expect(eyebrow()).toBeNull()
      await m.setProps({ on: true })
      // The eyebrow arrives: the paragraph and its content render in the same pass.
      expect(eyebrow()).not.toBeNull()
      expect(eyebrow()!.closest('p')).not.toBeNull()
      await m.setProps({ on: false })
      expect(eyebrow()).toBeNull()
    } finally {
      m.destroy()
    }
  })

  it("renders React's elements with no host or capture element of its own", async () => {
    const m = await mount(
      { on: true },
      `@if (p['on']) {<b slot="eyebrow" data-eyebrow>Today</b>}`,
      true,
    )
    try {
      // The consumer's children are exactly React's: the two neighbours and the
      // card (its root, so the host element itself), with no extra host or capture.
      const shape = (): string =>
        Array.from(m.host.childNodes)
          .filter(
            (n) => n.nodeType === 1 || (n.nodeType === 3 && (n.textContent ?? '').trim() !== ''),
          )
          .map((n) => (n.nodeType === 1 ? (n as Element).tagName : '#text'))
          .join(',')
      const eyebrow = (): HTMLElement | null => m.host.querySelector('[data-eyebrow]')
      expect(shape()).toBe('I,DIV,I')
      // The projected eyebrow renders bare inside its paragraph, no capture span.
      expect(eyebrow()?.parentElement?.tagName).toBe('P')
      await m.setProps({ on: false })
      expect(shape()).toBe('I,DIV,I')
      expect(eyebrow()).toBeNull()
    } finally {
      m.destroy()
    }
  })

  it('renders children and merges className without requiring legacy props', async () => {
    const { WeatherCard } = await import('../index.js')
    const Host = Component({
      selector: 'mol-weather-children-host',
      standalone: true,
      imports: [WeatherCard as Type<unknown>],
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `<div mol-weather-card [className]="'wc-custom'"><span data-custom>Custom conditions</span></div>`,
    })(class WeatherChildrenHost {})
    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    const host = ref.location.nativeElement as HTMLElement
    document.body.appendChild(host)
    try {
      appRef.attachView(ref.hostView)
      appRef.tick()
      appRef.tick()
      expect(host.innerHTML).toContain('wc-custom')
      expect(host.innerHTML).toContain('data-custom=""')
      expect(host.innerHTML).toContain('Custom conditions')
      expect(host.innerHTML).not.toContain('<svg')
      expect(host.innerHTML).not.toContain('°F')
    } finally {
      appRef.destroy()
      host.remove()
    }
  })

  it('renders children alongside legacy props', async () => {
    const { WeatherCard } = await import('../index.js')
    const Host = Component({
      selector: 'mol-weather-legacy-children-host',
      standalone: true,
      imports: [WeatherCard as Type<unknown>],
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `<div mol-weather-card [locationName]="'Seattle'" [temperature]="58" [className]="'wc-legacy'"><p data-extra>Rain expected</p></div>`,
    })(class WeatherLegacyChildrenHost {})
    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    const host = ref.location.nativeElement as HTMLElement
    document.body.appendChild(host)
    try {
      appRef.attachView(ref.hostView)
      appRef.tick()
      appRef.tick()
      expect(host.innerHTML).toContain('wc-legacy')
      expect(host.innerHTML).toContain('Seattle')
      expect(host.innerHTML).toContain('58°F')
      expect(host.innerHTML).toContain('data-extra=""')
      expect(host.innerHTML).toContain('Rain expected')
    } finally {
      appRef.destroy()
      host.remove()
    }
  })

  it('renders compound sub-components with children, className, and dataMolId', async () => {
    const {
      WeatherCard,
      WeatherCardBody,
      WeatherCardEyebrow,
      WeatherCardFooter,
      WeatherCardHeader,
      WeatherCardMeta,
      WeatherCardTitle,
    } = await import('../index.js')
    const Host = Component({
      selector: 'mol-weather-composed-host',
      standalone: true,
      imports: [
        WeatherCard as Type<unknown>,
        WeatherCardHeader as Type<unknown>,
        WeatherCardEyebrow as Type<unknown>,
        WeatherCardTitle as Type<unknown>,
        WeatherCardBody as Type<unknown>,
        WeatherCardMeta as Type<unknown>,
        WeatherCardFooter as Type<unknown>,
      ],
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `
        <div mol-weather-card [className]="'wc-composed'">
          <div mol-weather-card-header [className]="'wc-header'" [dataMolId]="'wc-header-id'">
            <div>
              <p mol-weather-card-eyebrow [className]="'wc-eyebrow'" [dataMolId]="'wc-eyebrow-id'">Right now</p>
              <h2 mol-weather-card-title [className]="'wc-title'" [dataMolId]="'wc-title-id'">Denver</h2>
            </div>
          </div>
          <div mol-weather-card-body [className]="'wc-body'" [dataMolId]="'wc-body-id'">
            <span>72°F</span>
          </div>
          <div mol-weather-card-meta [className]="'wc-meta'" [dataMolId]="'wc-meta-id'">
            <span>Feels like 70°</span>
          </div>
          <div mol-weather-card-footer [className]="'wc-footer'" [dataMolId]="'wc-footer-id'">
            <span>Hourly forecast</span>
          </div>
        </div>
      `,
    })(class WeatherComposedHost {})
    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection(), provideDomPlacement()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    const host = ref.location.nativeElement as HTMLElement
    document.body.appendChild(host)
    try {
      appRef.attachView(ref.hostView)
      appRef.tick()
      appRef.tick()
      expect(host.innerHTML).toContain('wc-composed')
      expect(host.innerHTML).toContain('data-mol-id="wc-header-id"')
      expect(host.innerHTML).toContain('wc-header')
      expect(host.innerHTML).toContain('data-mol-id="wc-eyebrow-id"')
      expect(host.innerHTML).toContain('Right now')
      expect(host.innerHTML).toContain('data-mol-id="wc-title-id"')
      expect(host.innerHTML).toContain('Denver')
      expect(host.innerHTML).toContain('data-mol-id="wc-body-id"')
      expect(host.innerHTML).toContain('72°F')
      expect(host.innerHTML).toContain('data-mol-id="wc-meta-id"')
      expect(host.innerHTML).toContain('Feels like 70°')
      expect(host.innerHTML).toContain('data-mol-id="wc-footer-id"')
      expect(host.innerHTML).toContain('Hourly forecast')
    } finally {
      appRef.destroy()
      host.remove()
    }
  })
})
