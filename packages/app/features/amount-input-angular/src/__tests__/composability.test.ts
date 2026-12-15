// @vitest-environment jsdom
/**
 * Composability of `AmountInput`: `children` rendered below the amount field
 * and `className` merged onto the outer container.
 * Port of `@molecule/app-amount-input-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@angular/compiler'
import '@molecule/app-framework-conformance/ui/setup'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'
import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AmountInput } from '../amount-input.component.js'

const noop = (): void => {}
const EXTRA = '<span data-mol-id="ai-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

let hostCount = 0
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider('en'))
})

async function renderRoot(props: Record<string, unknown>, content = ''): Promise<HTMLElement> {
  const Host = Component({
    selector: `mol-ai-comp-host-${hostCount++}`,
    standalone: true,
    imports: [AmountInput],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<div mol-amount-input [amount]="p['amount']" [onAmountChange]="p['onAmountChange']" [className]="p['className']">${content}</div>`,
  })(
    class SpecHost {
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
  cleanups.push(() => {
    appRef.destroy()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AmountInput composability', () => {
  it('renders children inside the outer container, below the amount field', async () => {
    const plain = stripComments((await renderRoot({ amount: 10, onAmountChange: noop })).outerHTML)
    const composed = stripComments(
      (await renderRoot({ amount: 10, onAmountChange: noop }, EXTRA)).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await renderRoot({ amount: 10, onAmountChange: noop })).classList]
    const merged = [
      ...(await renderRoot({ amount: 10, onAmountChange: noop, className: 'parity-cls' }))
        .classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })
})
