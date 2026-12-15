// @vitest-environment jsdom
/**
 * Composability of `AmountInput`: `children` rendered below the amount field
 * and `className` merged onto the outer container.
 * Port of `@molecule/app-amount-input-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@molecule/app-framework-conformance/ui/setup'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

import { AmountInput } from '../AmountInput.js'
import type { AmountInputProps } from '../types.js'

const noop = (): void => {}
const EXTRA = '<span data-mol-id="ai-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')
const mounted: Array<() => void> = []

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
  setProvider(createSimpleI18nProvider('en'))
})

function renderRoot(
  props: AmountInputProps,
  slots?: Record<string, () => VNodeChild[]>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(AmountInput, props, slots) }))
  app.mount(host)
  mounted.push(() => {
    app.unmount()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AmountInput composability', () => {
  it('renders children inside the outer container, below the amount field', () => {
    const plain = stripComments(renderRoot({ amount: 10, onAmountChange: noop }).outerHTML)
    const composed = stripComments(
      renderRoot(
        { amount: 10, onAmountChange: noop },
        { default: () => [h('span', { 'data-mol-id': 'ai-extra' }, 'extra')] },
      ).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = [...renderRoot({ amount: 10, onAmountChange: noop }).classList]
    const merged = [
      ...renderRoot({ amount: 10, onAmountChange: noop, className: 'parity-cls' }).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
