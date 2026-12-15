// @vitest-environment jsdom
import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

const { CurrencyDisplay } = await import('../currency-display.component.js')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe('CurrencyDisplay', () => {
  it('renders children and merges className', async () => {
    const Host = Component({
      selector: 'mol-currency-spec-host',
      standalone: true,
      imports: [CurrencyDisplay as Type<unknown>],
      changeDetection: ChangeDetectionStrategy.Eager,
      template: `<span mol-currency-display [amount]="19.99" [currency]="'USD'" [locale]="'en-US'" [className]="'custom-currency'"><span data-extra="">incl. VAT</span></span>`,
    })(class SpecHost {})

    const appRef: ApplicationRef = await createApplication({
      providers: [provideZonelessChangeDetection()],
    })
    const ref = createComponent(Host, { environmentInjector: appRef.injector })
    const host = ref.location.nativeElement as HTMLElement
    document.body.appendChild(host)
    appRef.attachView(ref.hostView)
    appRef.tick()
    cleanups.push(async () => {
      ref.destroy()
      host.remove()
      await appRef.destroy()
    })

    expect(host.innerHTML).toContain('custom-currency')
    expect(host.innerHTML).toContain('$19.99')
    expect(host.innerHTML).toContain('incl. VAT')
  })
})
