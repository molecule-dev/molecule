// @vitest-environment jsdom
/**
 * Composability of `AdjustmentSlider`: `children` rendered below the slider and
 * `className` merged onto the outer container.
 * Port of `@molecule/app-adjustment-slider-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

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

import { AdjustmentSlider } from '../AdjustmentSlider.js'
import type { AdjustmentSliderProps } from '../types.js'

const EXTRA = '<span data-mol-id="as-extra">extra</span>'

const mounted: Array<() => void> = []

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

function renderRoot(
  props: AdjustmentSliderProps,
  slots?: Record<string, () => VNodeChild[]>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(AdjustmentSlider, props, slots) }))
  app.mount(host)
  mounted.push(() => {
    app.unmount()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AdjustmentSlider composability', () => {
  it('renders children inside the outer container, below the slider', () => {
    const plain = stripComments(
      renderRoot({ label: 'Brightness', value: 25, onChange: () => {} }).outerHTML,
    )
    const composed = stripComments(
      renderRoot(
        { label: 'Brightness', value: 25, onChange: () => {} },
        { default: () => [h('span', { 'data-mol-id': 'as-extra' }, 'extra')] },
      ).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot({ label: 'Brightness', value: 25, onChange: () => {} }).classList]
    const merged = [
      ...renderRoot({
        label: 'Brightness',
        value: 25,
        onChange: () => {},
        className: 'parity-cls',
      }).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
