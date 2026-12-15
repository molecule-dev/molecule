// @vitest-environment jsdom
/**
 * Composability of `AdjustmentSlider`: `children` rendered below the slider and
 * `className` merged onto the outer container.
 * Port of `@molecule/app-adjustment-slider-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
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

const { AdjustmentSlider } = await import('../AdjustmentSlider.jsx')

const EXTRA = '<span data-mol-id="as-extra">extra</span>'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function renderRoot(view: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host.firstElementChild as HTMLElement
}

describe('AdjustmentSlider composability', () => {
  it('renders children inside the outer container, below the slider', () => {
    const plain = renderRoot(() => (
      <AdjustmentSlider label="Brightness" value={25} onChange={() => {}} />
    )).outerHTML
    const composed = renderRoot(() => (
      <AdjustmentSlider label="Brightness" value={25} onChange={() => {}}>
        <span data-mol-id="as-extra">extra</span>
      </AdjustmentSlider>
    )).outerHTML
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = [
      ...renderRoot(() => <AdjustmentSlider label="Brightness" value={25} onChange={() => {}} />)
        .classList,
    ]
    const merged = [
      ...renderRoot(() => (
        <AdjustmentSlider
          label="Brightness"
          value={25}
          onChange={() => {}}
          className="parity-cls"
        />
      )).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
