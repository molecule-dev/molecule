// @vitest-environment jsdom
/**
 * Composability of `AnnotationPin`: `children` rendered after the marker button
 * and before the popup, and `className` merged onto the root wrapper.
 * Port of `@molecule/app-annotation-pin-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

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

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nKey } from '@molecule/app-vue'

import { AnnotationPin } from '../AnnotationPin.js'
import type { AnnotationPinProps } from '../types.js'

const i18nProvider = createSimpleI18nProvider('en')
const EXTRA = '<span data-mol-id="ap-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')
const elementTags = (root: Element): string[] => Array.from(root.children).map((el) => el.tagName)

const mounted: Array<() => void> = []

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})

function renderRoot(
  props: AnnotationPinProps,
  slots?: Record<string, () => VNodeChild[]>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(AnnotationPin, props, slots) }))
  app.provide(I18nKey, i18nProvider)
  app.mount(host)
  mounted.push(() => {
    app.unmount()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AnnotationPin composability', () => {
  it('renders children inside the pin wrapper, after the marker and before the popup', () => {
    const plain = stripComments(renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 }).outerHTML)
    const composed = stripComments(
      renderRoot(
        { position: { x: 0.5, y: 0.5 }, label: 1 },
        { default: () => [h('span', { 'data-mol-id': 'ap-extra' }, 'extra')] },
      ).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('keeps children between the marker and the popup while selected', () => {
    const root = renderRoot(
      { position: { x: 0.5, y: 0.5 }, label: 1, note: 'Note', selected: true },
      { default: () => [h('span', { 'data-mol-id': 'ap-extra' }, 'extra')] },
    )
    expect(elementTags(root)).toEqual(['BUTTON', 'SPAN', 'DIV'])
    expect(root.querySelector('[data-mol-id="ap-extra"]')?.textContent).toBe('extra')
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1 }).classList]
    const merged = [
      ...renderRoot({ position: { x: 0.5, y: 0.5 }, label: 1, className: 'parity-cls' }).classList,
    ]
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
