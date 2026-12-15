// @vitest-environment jsdom
/**
 * Composability of `AnnotationPin`: `children` rendered after the marker button
 * and before the popup, and `className` merged onto the root wrapper.
 * Port of `@molecule/app-annotation-pin-react/src/__tests__/composability.test.tsx`.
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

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

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AnnotationPin } from '../annotation-pin.component.js'

const EXTRA = '<span data-mol-id="ap-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')
const elementTags = (root: Element): string[] => Array.from(root.children).map((el) => el.tagName)

let hostCount = 0
const cleanups: Array<() => void> = []

beforeEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
})

async function renderRoot(props: Record<string, unknown>, content = ''): Promise<HTMLElement> {
  const Host = Component({
    selector: `mol-ap-comp-host-${hostCount++}`,
    standalone: true,
    imports: [AnnotationPin],
    changeDetection: ChangeDetectionStrategy.Eager,
    template: `<div mol-annotation-pin [position]="p['position']" [label]="p['label']" [note]="p['note']" [selected]="p['selected']" [className]="p['className']">${content}</div>`,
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

describe('AnnotationPin composability', () => {
  it('renders children inside the pin wrapper, after the marker and before the popup', async () => {
    const plain = stripComments(
      (await renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 })).outerHTML,
    )
    const composed = stripComments(
      (await renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 }, EXTRA)).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('keeps children between the marker and the popup while selected', async () => {
    const root = await renderRoot(
      { position: { x: 0.5, y: 0.5 }, label: 1, note: 'Note', selected: true },
      EXTRA,
    )
    expect(elementTags(root)).toEqual(['BUTTON', 'SPAN', 'DIV'])
    expect(root.querySelector('[data-mol-id="ap-extra"]')?.textContent).toBe('extra')
  })

  it('merges className onto the root element', async () => {
    const plain = [...(await renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 })).classList]
    const merged = [
      ...(await renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1, className: 'parity-cls' }))
        .classList,
    ]
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })
})
