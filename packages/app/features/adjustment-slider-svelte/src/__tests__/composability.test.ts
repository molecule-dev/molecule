// @vitest-environment jsdom
/**
 * Composability of `AdjustmentSlider`: `children` rendered below the slider and
 * `className` merged onto the outer container.
 * Port of `@molecule/app-adjustment-slider-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import {
  type ComponentProps,
  createRawSnippet,
  flushSync,
  mount,
  type Snippet,
  unmount,
} from 'svelte'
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

import AdjustmentSlider from '../AdjustmentSlider.svelte'

const EXTRA = '<span data-mol-id="as-extra">extra</span>'

const raw = (markup: string): Snippet => createRawSnippet(() => ({ render: () => markup }))
const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

const mounted: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

function renderRoot(props: ComponentProps<typeof AdjustmentSlider>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  mounted.push(mount(AdjustmentSlider, { target: host, props }))
  flushSync()
  return host.firstElementChild as HTMLElement
}

describe('AdjustmentSlider composability', () => {
  it('renders children inside the outer container, below the slider', () => {
    const plain = stripComments(
      renderRoot({ label: 'Brightness', value: 25, onChange: () => {} }).outerHTML,
    )
    const composed = stripComments(
      renderRoot({
        label: 'Brightness',
        value: 25,
        onChange: () => {},
        children: raw(EXTRA),
      }).outerHTML,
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
