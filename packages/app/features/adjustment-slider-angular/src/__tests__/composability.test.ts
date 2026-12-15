// @vitest-environment jsdom
/**
 * Composability of `AdjustmentSlider`: `children` rendered below the slider and
 * `className` merged onto the outer container.
 * Port of `@molecule/app-adjustment-slider-react/src/__tests__/composability.test.tsx`.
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
        if (prop === 'sp') return () => ({})
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

const { AdjustmentSlider } = await import('../adjustment-slider.component.js')

const EXTRA = '<span data-mol-id="as-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

let hostCounter = 0
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
})

async function renderRoot(props: Record<string, unknown>, content = ''): Promise<HTMLElement> {
  const Host = Component({
    selector: `mol-as-comp-host-${hostCounter++}`,
    standalone: true,
    imports: [AdjustmentSlider],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<div mol-adjustment-slider [label]="p['label']" [value]="p['value']" [onChange]="p['onChange']" [className]="p['className']">${content}</div>`,
  })(
    class SpecHost {
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  cleanups.push(() => {
    appRef.destroy()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AdjustmentSlider composability', () => {
  it('renders children inside the outer container, below the slider', async () => {
    const plain = stripComments(
      (await renderRoot({ label: 'Brightness', value: 25, onChange: () => {} })).outerHTML,
    )
    const composed = stripComments(
      (await renderRoot({ label: 'Brightness', value: 25, onChange: () => {} }, EXTRA)).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [
      ...(await renderRoot({ label: 'Brightness', value: 25, onChange: () => {} })).classList,
    ]
    const merged = [
      ...(
        await renderRoot({
          label: 'Brightness',
          value: 25,
          onChange: () => {},
          className: 'parity-cls',
        })
      ).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })
})
